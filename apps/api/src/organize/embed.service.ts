import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AiGateway } from '../ai/ai-gateway';
import { PrismaService } from '../database/prisma.service';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { DocumentUnavailableError, RetentionService } from '../retention/retention.service';
import { embeddingInput, inputHash, vectorLiteral } from './organize-text';
import { ChunkWork, EMBED_MAX_CHUNKS, StoredChunkVector, batches, isChunkOnly, pendingChunks } from '../search/chunk-embed';

export const EMBED_PRIORITY = -1;
export const EMBED_ATTEMPTS = 3;
export const ORGANIZE_PRIORITY = -2;
export const ORGANIZE_ATTEMPTS = 3;
const EMBED_LEASE_SECONDS = 300;
export const EXCERPT_CHUNKS = 5;

interface Target { userId: string; documentId: string; versionId: string }

export async function queueEmbed(db: Prisma.TransactionClient, jobs: JobQueue, target: Target, idempotencyKey: string): Promise<void> {
  await jobs.enqueue(db, { ...target, kind: 'EMBED', idempotencyKey, priority: EMBED_PRIORITY, maxAttempts: EMBED_ATTEMPTS });
}

export async function queueOrganize(db: Prisma.TransactionClient, jobs: JobQueue, userId: string, availableAt?: Date): Promise<void> {
  const now = new Date();
  if (!availableAt && db.aIJob.updateMany) {
    await db.aIJob.updateMany({
      where: { userId, kind: 'ORGANIZE', status: 'QUEUED', availableAt: { gt: now } },
      data: { availableAt: now, updatedAt: now },
    });
  }
  const waiting = await db.aIJob.count({ where: { userId, kind: 'ORGANIZE', status: { in: ['QUEUED', 'FAILED'] } } });
  if (waiting) return;
  await jobs.enqueue(db, {
    userId, kind: 'ORGANIZE', idempotencyKey: `organize:${userId}:${randomUUID()}`, priority: ORGANIZE_PRIORITY, maxAttempts: ORGANIZE_ATTEMPTS,
    ...(availableAt ? { availableAt } : {}),
  });
}

@Injectable()
export class EmbedService {
  private readonly logger = new Logger(EmbedService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (!job.documentId || !job.versionId) throw new Error('INVALID_JOB');
    const target = { userId: job.userId, documentId: job.documentId, versionId: job.versionId };
    const model = this.ai.embedModel;
    if (!model) return;
    const document = await this.prisma.document.findFirst({
      where: { id: target.documentId, userId: target.userId, deletedAt: null }, select: { title: true, organizeRequestedAt: true, originalTrashedAt: true },
    });
    if (!document) return;
    if (!isChunkOnly(job.payload)) await this.embedDocument(job, target, model, document);
    if (!document.originalTrashedAt) await this.embedChunks(job, target, model, document.title);
  }

  private async embedDocument(job: ClaimedJob, target: Target, model: string, document: { title: string; organizeRequestedAt: Date | null }): Promise<void> {
    const summary = await this.prisma.summary.findUnique({
      where: { versionId: target.versionId }, select: { status: true, text: true, keyPoints: true, details: true },
    });
    const ready = summary?.status === 'READY' ? summary : null;
    const excerpt = ready ? null : (await this.prisma.documentChunk.findMany({
      where: { versionId: target.versionId, userId: target.userId }, orderBy: { ordinal: 'asc' }, take: EXCERPT_CHUNKS, select: { content: true },
    })).map((chunk) => chunk.content).join('\n');
    const text = embeddingInput({ title: document.title, summary: ready, excerpt });
    const hash = inputHash(model, text);
    const stored = await this.prisma.documentEmbedding.findUnique({ where: { versionId: target.versionId }, select: { inputHash: true } });
    let vector: number[] | null = null;
    if (stored?.inputHash !== hash) {
      if (!await this.jobs.extend(job, EMBED_LEASE_SECONDS)) throw new Error('LEASE_LOST');
      [vector] = await this.ai.embed([text]);
    }
    await this.prisma.$transaction(async (transaction) => {
      try {
        await this.retention.assertMayStore(transaction, target.userId, target.documentId);
      } catch (error) {
        if (error instanceof DocumentUnavailableError) return;
        throw error;
      }
      if (!await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      if (vector) {
        await transaction.$executeRaw`
          INSERT INTO "DocumentEmbedding" ("userId", "documentId", "versionId", "model", "inputHash", "embedding", "updatedAt")
          VALUES (${target.userId}::uuid, ${target.documentId}::uuid, ${target.versionId}::uuid, ${model}, ${hash}, ${vectorLiteral(vector)}::vector, now())
          ON CONFLICT ("versionId") DO UPDATE
          SET "model" = EXCLUDED."model", "inputHash" = EXCLUDED."inputHash", "embedding" = EXCLUDED."embedding", "updatedAt" = now()`;
        this.logger.log(`Vector version ${target.versionId}: ${vector.length} chiều.`);
      }
      if (document.organizeRequestedAt) await queueOrganize(transaction, this.jobs, target.userId);
    });
  }

  private async embedChunks(job: ClaimedJob, target: Target, model: string, title: string): Promise<void> {
    const chunks = await this.prisma.documentChunk.findMany({
      where: { versionId: target.versionId, userId: target.userId }, orderBy: { ordinal: 'asc' }, take: EMBED_MAX_CHUNKS, select: { id: true, content: true },
    });
    if (!chunks.length) return;
    const stored = await this.prisma.$queryRaw<StoredChunkVector[]>`
      SELECT "chunkId", "model", "inputHash" FROM "ChunkEmbedding"
      WHERE "userId" = ${target.userId}::uuid AND "versionId" = ${target.versionId}::uuid`;
    const work = pendingChunks(model, title, chunks, stored);
    let saved = 0;
    for (const batch of batches(work)) {
      if (!await this.jobs.extend(job, EMBED_LEASE_SECONDS)) throw new Error('LEASE_LOST');
      const vectors = await this.ai.embed(batch.map((item) => item.text));
      if (!await this.storeChunks(job, target, model, batch, vectors)) return;
      saved += batch.length;
    }
    if (saved) this.logger.log(`Vector đoạn version ${target.versionId}: ${saved}/${chunks.length} đoạn.`);
  }

  private async storeChunks(job: ClaimedJob, target: Target, model: string, batch: ChunkWork[], vectors: number[][]): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      try {
        await this.retention.assertMayStore(transaction, target.userId, target.documentId);
      } catch (error) {
        if (error instanceof DocumentUnavailableError) return false;
        throw error;
      }
      if (!await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const live = await transaction.document.count({ where: { id: target.documentId, userId: target.userId, originalTrashedAt: null } });
      if (!live) return false;
      const rows = batch.map((item, index) => Prisma.sql`(
        ${target.userId}::uuid, ${target.documentId}::uuid, ${target.versionId}::uuid, ${item.chunkId}::uuid, ${model}, ${item.hash},
        ${vectorLiteral(vectors[index])}::vector, now())`);
      await transaction.$executeRaw`
        INSERT INTO "ChunkEmbedding" ("userId", "documentId", "versionId", "chunkId", "model", "inputHash", "embedding", "updatedAt")
        SELECT r.* FROM (VALUES ${Prisma.join(rows)}) AS r("userId", "documentId", "versionId", "chunkId", "model", "inputHash", "embedding", "updatedAt")
        WHERE EXISTS (SELECT 1 FROM "DocumentChunk" c WHERE c."id" = r."chunkId" AND c."versionId" = r."versionId")
        ON CONFLICT ("chunkId") DO UPDATE
        SET "model" = EXCLUDED."model", "inputHash" = EXCLUDED."inputHash", "embedding" = EXCLUDED."embedding", "updatedAt" = now()`;
      return true;
    });
  }

  async markFailed(job: ClaimedJob): Promise<void> {
    if (!job.documentId || isChunkOnly(job.payload)) return;
    await this.prisma.document.updateMany({
      where: { id: job.documentId, userId: job.userId, organizeRequestedAt: { not: null } },
      data: { organizeRequestedAt: null },
    });
  }
}
