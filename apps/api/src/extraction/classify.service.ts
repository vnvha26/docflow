import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AiGateway } from '../ai/ai-gateway';
import { API_CONFIG, ExtractionConfig } from '../config';
import { PrismaService } from '../database/prisma.service';
import { DocumentTypesService } from '../document-types/document-types.service';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { DocumentUnavailableError, RetentionService } from '../retention/retention.service';
import { joinChunks } from '../summary/summary-text';
import { queueExtract } from './extract.service';
import { ClassifyOutput, classifyInput, classifyInstructions, classifySchema, decideType } from './classify-text';

const CLASSIFY_LEASE_SECONDS = 300;
const CLASSIFY_OUTPUT_TOKENS = 400;
export const CLASSIFY_PRIORITY = 0;
export const CLASSIFY_ATTEMPTS = 3;

interface Target { userId: string; documentId: string; versionId: string }

export async function queueClassify(db: Prisma.TransactionClient, jobs: JobQueue, target: Target, idempotencyKey: string): Promise<void> {
  await jobs.enqueue(db, {
    userId: target.userId, kind: 'CLASSIFY', documentId: target.documentId, versionId: target.versionId,
    idempotencyKey, priority: CLASSIFY_PRIORITY, maxAttempts: CLASSIFY_ATTEMPTS,
  });
}

@Injectable()
export class ClassifyService {
  private readonly logger = new Logger(ClassifyService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(DocumentTypesService) private readonly types: DocumentTypesService,
    @Inject(API_CONFIG) private readonly config: { extraction: ExtractionConfig },
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (!job.documentId || !job.versionId) throw new Error('INVALID_JOB');
    const target = { userId: job.userId, documentId: job.documentId, versionId: job.versionId };
    const document = await this.prisma.document.findFirst({
      where: { id: target.documentId, userId: target.userId, deletedAt: null },
      select: { title: true, versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true, parseState: true } } },
    });
    const latest = document?.versions[0];
    if (!document || latest?.id !== target.versionId || latest.parseState !== 'SUCCEEDED') return;
    if (await this.prisma.extractedMetadata.count({ where: { documentId: target.documentId, status: 'CONFIRMED' } })) return;
    const chunks = await this.prisma.documentChunk.findMany({
      where: { versionId: target.versionId, userId: target.userId }, orderBy: { ordinal: 'asc' },
      select: { content: true, charStart: true, charEnd: true },
    });
    if (!chunks.length) return;
    const types = await this.types.active();
    if (!types.length) throw new Error('NO_DOCUMENT_TYPES');
    const codes = types.map((type) => type.code);
    if (!await this.jobs.extend(job, CLASSIFY_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const result = await this.ai.complete<ClassifyOutput>({
      name: 'classify', instructions: classifyInstructions(types), document: classifyInput(document.title, joinChunks(chunks)),
      schema: classifySchema(codes), maxOutputTokens: CLASSIFY_OUTPUT_TOKENS,
    });
    const decision = decideType(result.value, codes, this.config.extraction.classifyMin);
    if (!await this.jobs.extend(job, CLASSIFY_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    await this.prisma.$transaction(async (transaction) => {
      try {
        await this.retention.assertMayStore(transaction, target.userId, target.documentId);
      } catch (error) {
        if (error instanceof DocumentUnavailableError) return;
        throw error;
      }
      if (!await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const confirmed = await transaction.extractedMetadata.count({ where: { documentId: target.documentId, status: 'CONFIRMED' } });
      if (confirmed) return;
      const saved = await transaction.$executeRaw`
        UPDATE "Document" d SET "typeCode" = ${decision.typeCode}, "revision" = d."revision" + 1
        WHERE d."id" = ${target.documentId}::uuid AND d."userId" = ${target.userId}::uuid AND d."deletedAt" IS NULL
          AND EXISTS (SELECT 1 FROM "DocumentVersion" v WHERE v."id" = ${target.versionId}::uuid AND v."documentId" = d."id")`;
      if (!saved) return;
      if (decision.accepted) await queueExtract(transaction, this.jobs, target, decision.typeCode);
      this.logger.log(`Phân loại version ${target.versionId}: ${decision.typeCode} (${decision.confidence}).`);
    });
  }
}
