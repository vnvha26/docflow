import { Inject, Injectable, Logger } from '@nestjs/common';
import { refreshSearch } from '../search/search-index';
import { Prisma } from '@prisma/client';
import { AiGateway } from '../ai/ai-gateway';
import { API_CONFIG, OrganizeConfig } from '../config';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { freeDocumentTitle, MAX_FOLDER_DEPTH } from '../folders/names';
import { depthOf } from '../folders/tree';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { EXCERPT_CHUNKS, queueOrganize } from './embed.service';
import { blendVectors, centroid, cosine } from './organize-math';
import { Asker, FolderMember, PendingGroup, Plan, planOrganize, PlanDoc, PlanFolder } from './organize-plan';
import {
  embeddingInput, folderInput, inputHash, NAME_INSTRUCTIONS, nameInput, nameSchema, parseVector, PICK_INSTRUCTIONS, pickInput, pickSchema, vectorLiteral,
} from './organize-text';

const ORGANIZE_LEASE_SECONDS = 300;
const SAMPLE_TITLES = 3;
const MAX_FOLDER_MEMBERS = 24;
const PARENT_CHOICES = 15;
const NAME_WEIGHT = 0.35;
const CHILD_WEIGHT = 0.4;
const IDLE_WAIT_MS = 10_000;

interface WaitingRow {
  id: string;
  title: string;
  versionId: string;
  mimeType: string;
  requestedAt: Date;
  text: string | null;
  keyPoints: Prisma.JsonValue;
  details: Prisma.JsonValue;
  vector: string;
}
interface AvgRow { folderId: string; vector: string }
interface MemberRow { folderId: string; title: string; vector: string }
interface PendingRow { groupKey: string; name: string; parentId: string | null; vector: string }

@Injectable()
export class OrganizeService {
  private readonly logger = new Logger(OrganizeService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(API_CONFIG) private readonly config: { organize: OrganizeConfig },
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    const model = this.ai.embedModel;
    if (!model) return;
    const userId = job.userId;
    const docs = await this.waiting(userId, model);
    const folders = docs.length ? await this.folders(userId, model, job) : [];
    const rejected = await this.rejected(userId, docs.map((doc) => doc.id));
    const pending = docs.length ? await this.pendingGroups(userId, model) : [];
    const waitMs = await this.waitWindowMs(userId, docs.map((doc) => doc.id));
    const now = Date.now();
    const fresh = new Map<string, number>();
    for (const doc of docs) {
      const remaining = waitMs - (now - doc.requestedAt.getTime());
      if (remaining > 0) fresh.set(doc.id, remaining);
    }
    const plan = await planOrganize(docs, folders, rejected, pending, this.config.organize, this.asker(job), (id) => fresh.has(id));
    const nextCheckMs = plan.waiting.length
      ? Math.max(1_000, Math.min(12_000, Math.min(...plan.waiting.map((id) => fresh.get(id) ?? 2_000)) + 250))
      : null;
    await this.apply(job, plan, nextCheckMs);
  }

  async markFailed(job: ClaimedJob): Promise<void> {
    await this.prisma.document.updateMany({
      where: { userId: job.userId, organizeRequestedAt: { not: null } },
      data: { organizeRequestedAt: null },
    });
  }

  private async waitWindowMs(userId: string, readyIds: string[]): Promise<number> {
    const maxWaitMs = this.config.organize.waitSeconds * 1000;
    const [activeJobs, unembedded] = await Promise.all([
      this.prisma.aIJob.count({
        where: { userId, kind: { in: ['PARSE', 'SUMMARIZE', 'EMBED'] }, status: { in: ['QUEUED', 'RUNNING', 'FAILED'] } },
      }),
      this.prisma.document.count({
        where: { userId, deletedAt: null, folderId: null, organizeRequestedAt: { not: null }, ...(readyIds.length ? { id: { notIn: readyIds } } : {}) },
      }),
    ]);
    return activeJobs > 0 || unembedded > 0 ? maxWaitMs : Math.min(maxWaitMs, IDLE_WAIT_MS);
  }

  private async waiting(userId: string, model: string): Promise<(PlanDoc & { requestedAt: Date })[]> {
    const rows = await this.prisma.$queryRaw<WaitingRow[]>`
      SELECT DISTINCT ON (d."id") d."id", d."title", v."id" AS "versionId", v."mimeType",
        d."organizeRequestedAt" AS "requestedAt", s."text", s."keyPoints", s."details", e."embedding"::text AS "vector"
      FROM "Document" d
      JOIN "DocumentVersion" v ON v."documentId" = d."id"
      JOIN "DocumentEmbedding" e ON e."versionId" = v."id" AND e."model" = ${model}
      LEFT JOIN "Summary" s ON s."versionId" = v."id" AND s."status" = 'READY'
      WHERE d."userId" = ${userId}::uuid AND d."organizeRequestedAt" IS NOT NULL AND d."deletedAt" IS NULL AND d."folderId" IS NULL
      ORDER BY d."id", v."number" DESC`;
    const missingSummary = rows.filter((row) => !row.text).map((row) => row.versionId);
    const excerpts = new Map<string, string>();
    if (missingSummary.length) {
      const chunks = await this.prisma.documentChunk.findMany({
        where: { userId, versionId: { in: missingSummary }, ordinal: { lt: EXCERPT_CHUNKS } },
        orderBy: [{ versionId: 'asc' }, { ordinal: 'asc' }],
        select: { versionId: true, content: true },
      });
      for (const chunk of chunks) {
        excerpts.set(chunk.versionId, `${excerpts.get(chunk.versionId) ? `${excerpts.get(chunk.versionId)}\n` : ''}${chunk.content}`);
      }
    }
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      vector: parseVector(row.vector),
      requestedAt: row.requestedAt,
      text: embeddingInput({
        title: row.title,
        mimeType: row.mimeType,
        summary: row.text ? { text: row.text, keyPoints: row.keyPoints, details: row.details } : null,
        excerpt: row.text ? null : excerpts.get(row.versionId) ?? null,
      }),
    }));
  }

  private async folders(userId: string, model: string, job: ClaimedJob): Promise<PlanFolder[]> {
    const rows = await this.prisma.folder.findMany({
      where: { userId, deletedAt: null }, select: { id: true, name: true, parentId: true, purpose: true }, orderBy: { createdAt: 'asc' },
    });
    if (!rows.length) return [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const path = (id: string): string => {
      const names: string[] = [];
      for (let current = byId.get(id); current && names.length < 10; current = current.parentId ? byId.get(current.parentId) : undefined) names.unshift(current.name);
      return names.join(' / ');
    };
    const [averages, recentMembers, names] = await Promise.all([
      this.prisma.$queryRaw<AvgRow[]>`
        SELECT d."folderId", AVG(e."embedding")::text AS "vector"
        FROM "Document" d
        JOIN "DocumentEmbedding" e ON e."documentId" = d."id" AND e."model" = ${model}
        WHERE d."userId" = ${userId}::uuid AND d."deletedAt" IS NULL AND d."folderId" IS NOT NULL
          AND e."versionId" = (SELECT w."id" FROM "DocumentVersion" w WHERE w."documentId" = d."id" ORDER BY w."number" DESC LIMIT 1)
        GROUP BY d."folderId"`,
      this.prisma.$queryRaw<MemberRow[]>`
        SELECT "folderId", "title", "vector" FROM (
          SELECT d."folderId", d."title", e."embedding"::text AS "vector",
            ROW_NUMBER() OVER (PARTITION BY d."folderId" ORDER BY d."updatedAt" DESC, d."id" DESC) AS "rn"
          FROM "Document" d
          JOIN "DocumentEmbedding" e ON e."documentId" = d."id" AND e."model" = ${model}
          WHERE d."userId" = ${userId}::uuid AND d."deletedAt" IS NULL AND d."folderId" IS NOT NULL
            AND e."versionId" = (SELECT w."id" FROM "DocumentVersion" w WHERE w."documentId" = d."id" ORDER BY w."number" DESC LIMIT 1)
        ) ranked WHERE "rn" <= ${MAX_FOLDER_MEMBERS}`,
      this.folderVectors(userId, model, rows.map((row) => ({ id: row.id, text: folderInput({ path: path(row.id), purpose: row.purpose }) })), job),
    ]);
    const avgByFolder = new Map(averages.map((row) => [row.folderId, parseVector(row.vector)]));
    const membersByFolder = new Map<string, FolderMember[]>();
    for (const member of recentMembers) {
      const list = membersByFolder.get(member.folderId) ?? [];
      list.push({ title: member.title, vector: parseVector(member.vector) });
      membersByFolder.set(member.folderId, list);
    }
    return rows.map((row) => {
      const nameVec = names.get(row.id) ?? null;
      const docAvg = avgByFolder.get(row.id) ?? null;
      const childVectors = docAvg ? [] : rows
        .filter((child) => child.parentId === row.id)
        .flatMap((child) => {
          const v = avgByFolder.get(child.id) ?? names.get(child.id);
          return v ? [v] : [];
        });
      const subAvg = childVectors.length ? centroid(childVectors) : null;
      const combined = docAvg ? blendVectors(nameVec, docAvg, NAME_WEIGHT) : blendVectors(nameVec, subAvg, 1 - CHILD_WEIGHT);
      const members = membersByFolder.get(row.id) ?? [];
      return {
        id: row.id,
        path: path(row.id),
        purpose: row.purpose,
        vector: combined,
        nameVector: nameVec,
        members,
        samples: members.slice(0, SAMPLE_TITLES).map((item) => item.title),
        canNest: depthOf(rows, row.id) < MAX_FOLDER_DEPTH,
      };
    });
  }

  private async folderVectors(userId: string, model: string, folders: { id: string; text: string }[], job: ClaimedJob): Promise<Map<string, number[]>> {
    const stored = await this.prisma.$queryRaw<{ folderId: string; inputHash: string; vector: string }[]>`
      SELECT "folderId", "inputHash", "embedding"::text AS "vector" FROM "FolderEmbedding" WHERE "userId" = ${userId}::uuid`;
    const vectors = new Map<string, number[]>();
    const missing: { id: string; text: string; hash: string }[] = [];
    for (const folder of folders) {
      const hash = inputHash(model, folder.text);
      const row = stored.find((item) => item.folderId === folder.id && item.inputHash === hash);
      if (row) vectors.set(folder.id, parseVector(row.vector));
      else missing.push({ ...folder, hash });
    }
    if (!missing.length) return vectors;
    if (!await this.jobs.extend(job, ORGANIZE_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const fresh = await this.ai.embed(missing.map((folder) => folder.text));
    for (const [index, folder] of missing.entries()) {
      vectors.set(folder.id, fresh[index]);
      await this.prisma.$executeRaw`
        INSERT INTO "FolderEmbedding" ("folderId", "userId", "model", "inputHash", "embedding", "updatedAt")
        SELECT f."id", f."userId", ${model}, ${folder.hash}, ${vectorLiteral(fresh[index])}::vector, now()
        FROM "Folder" f WHERE f."id" = ${folder.id}::uuid AND f."userId" = ${userId}::uuid AND f."deletedAt" IS NULL
        ON CONFLICT ("folderId") DO UPDATE
        SET "model" = EXCLUDED."model", "inputHash" = EXCLUDED."inputHash", "embedding" = EXCLUDED."embedding", "updatedAt" = now()`;
    }
    return vectors;
  }

  private async rejected(userId: string, documentIds: string[]): Promise<Map<string, Set<string>>> {
    const rows = documentIds.length ? await this.prisma.folderSuggestion.findMany({
      where: { userId, documentId: { in: documentIds }, status: { in: ['REJECTED', 'UNDONE'] }, folderId: { not: null } },
      select: { documentId: true, folderId: true },
    }) : [];
    const map = new Map<string, Set<string>>();
    for (const row of rows) map.set(row.documentId, (map.get(row.documentId) ?? new Set()).add(row.folderId!));
    return map;
  }

  private async pendingGroups(userId: string, model: string): Promise<PendingGroup[]> {
    const rows = await this.prisma.$queryRaw<PendingRow[]>`
      SELECT s."groupKey", s."newFolderName" AS "name", s."newParentId" AS "parentId", e."embedding"::text AS "vector"
      FROM "FolderSuggestion" s
      JOIN "DocumentEmbedding" e ON e."documentId" = s."documentId" AND e."model" = ${model}
      WHERE s."userId" = ${userId}::uuid AND s."status" = 'PENDING' AND s."newFolderName" IS NOT NULL`;
    const groups = new Map<string, { row: PendingRow; vectors: number[][] }>();
    for (const row of rows) {
      const group = groups.get(row.groupKey) ?? { row, vectors: [] };
      group.vectors.push(parseVector(row.vector));
      groups.set(row.groupKey, group);
    }
    return [...groups.values()].map(({ row, vectors }) => ({ groupKey: row.groupKey, name: row.name, parentId: row.parentId, vector: centroid(vectors)! }));
  }

  private asker(job: ClaimedJob): Asker {
    const ask = async <T>(name: string, instructions: string, document: string, schema: ReturnType<typeof pickSchema>): Promise<T> => {
      if (!await this.jobs.extend(job, ORGANIZE_LEASE_SECONDS)) throw new Error('LEASE_LOST');
      return (await this.ai.complete<T>({ name, instructions, document: document.slice(0, this.ai.maxInputChars), schema })).value;
    };
    return {
      pickFolder: async (doc, choices) => {
        const answer = await ask<{ choice: string; sure: boolean; reason: string }>('organize-pick', PICK_INSTRUCTIONS, pickInput(doc, choices), pickSchema(choices.length));
        const index = /^F(\d+)$/.exec(answer.choice)?.[1];
        return { folderId: index ? choices[Number(index) - 1]?.id ?? null : null, sure: answer.sure, reason: answer.reason };
      },
      nameGroup: async (docs, folders) => {
        const centre = centroid(docs.map((doc) => doc.vector))!;
        const parents = folders.filter((folder) => folder.vector && folder.canNest !== false)
          .sort((a, b) => cosine(centre, b.vector!) - cosine(centre, a.vector!)).slice(0, PARENT_CHOICES);
        const answer = await ask<{ name: string; parent: string }>('organize-name', NAME_INSTRUCTIONS, nameInput(docs, parents), nameSchema(parents.length));
        const index = /^F(\d+)$/.exec(answer.parent)?.[1];
        return { name: answer.name, parentId: index ? parents[Number(index) - 1]?.id ?? null : null };
      },
    };
  }

  private async apply(job: ClaimedJob, plan: Plan, nextCheckMs: number | null): Promise<void> {
    const userId = job.userId;
    const counts = { auto: 0, review: 0, grouped: 0 };
    await this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      if (!await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const live = new Map((await transaction.document.findMany({
        where: { id: { in: plan.done }, userId, deletedAt: null, folderId: null, organizeRequestedAt: { not: null } },
        select: { id: true, title: true },
      })).map((row) => [row.id, row]));
      const targets = [...plan.moves.map((move) => move.folderId), ...plan.groups.flatMap((group) => (group.parentId ? [group.parentId] : []))];
      const folders = new Set((await transaction.folder.findMany({
        where: { id: { in: targets }, userId, deletedAt: null }, select: { id: true },
      })).map((row) => row.id));
      const now = new Date();
      for (const move of plan.moves) {
        const document = live.get(move.documentId);
        if (!document || !folders.has(move.folderId)) continue;
        await this.closeOpen(transaction, userId, document.id);
        if (move.mode === 'AUTO') {
          const free = await freeDocumentTitle(transaction, userId, move.folderId, document.title, document.id);
          await transaction.document.update({
            where: { id: document.id }, data: { folderId: move.folderId, title: free.name, revision: { increment: 1 } },
          });
          await refreshSearch(transaction, userId, [document.id]);
          counts.auto++;
        } else {
          counts.review++;
        }
        await transaction.folderSuggestion.create({
          data: {
            userId, documentId: document.id, folderId: move.folderId, groupKey: move.folderId, reason: move.reason, score: move.score, mode: move.mode,
            status: move.mode === 'AUTO' ? 'AUTO_APPLIED' : 'PENDING', appliedAt: move.mode === 'AUTO' ? now : null,
          },
        });
      }
      for (const group of plan.groups) {
        const parentId = group.parentId && folders.has(group.parentId) ? group.parentId : null;
        for (const documentId of group.documentIds) {
          if (!live.has(documentId)) continue;
          await this.closeOpen(transaction, userId, documentId);
          await transaction.folderSuggestion.create({
            data: { userId, documentId, newFolderName: group.name.slice(0, 100), newParentId: parentId, groupKey: group.groupKey, score: group.score, mode: 'REVIEW' },
          });
          counts.grouped++;
        }
      }
      await transaction.document.updateMany({
        where: { userId, organizeRequestedAt: { not: null }, OR: [{ id: { in: plan.done } }, { folderId: { not: null } }] },
        data: { organizeRequestedAt: null },
      });
      if (nextCheckMs !== null) {
        await queueOrganize(transaction, this.jobs, userId, new Date(Date.now() + nextCheckMs));
      }
    });
    this.logger.log(`Phân loại user ${userId}: ${plan.done.length} tệp, tự chuyển ${counts.auto}, chờ duyệt ${counts.review}, thư mục mới ${counts.grouped}, chờ thêm ${plan.waiting.length}.`);
  }

  private async closeOpen(transaction: Prisma.TransactionClient, userId: string, documentId: string): Promise<void> {
    await transaction.folderSuggestion.updateMany({ where: { userId, documentId, status: 'PENDING' }, data: { status: 'STALE', decidedAt: new Date() } });
  }
}
