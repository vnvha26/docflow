import { Inject, Injectable, Logger } from '@nestjs/common';
import { AiConfig, API_CONFIG, OcrConfig } from '../config';
import { FileVault } from '../crypto/file-vault.service';
import { CLASSIFY_ATTEMPTS, CLASSIFY_PRIORITY } from '../extraction/classify.service';
import { CLASSIFY_PROMPT_VERSION } from '../extraction/classify-text';
import { EXTRACT_ATTEMPTS, EXTRACT_PRIORITY } from '../extraction/extract.service';
import { EXTRACT_PROMPT_VERSION } from '../extraction/extract-text';
import { OTHER_TYPE } from '../document-types/document-types';
import { lockUserFiles } from '../database/locks';
import { ACTION_SCHEDULE_SELECT, activeIntegrations, materializeAction } from '../obligations/obligation-sync';
import { PrismaService } from '../database/prisma.service';
import { EMBED_ATTEMPTS, EMBED_PRIORITY, ORGANIZE_ATTEMPTS, ORGANIZE_PRIORITY } from '../organize/embed.service';
import { parserVersion } from '../parsing/text';
import { ObjectStorage } from '../storage/object-storage';
import { refreshSearch, staleSearchDocuments } from '../search/search-index';
import { CHUNK_SCOPE, EMBED_MAX_CHUNKS } from '../search/chunk-embed';
import { SUMMARY_ATTEMPTS, SUMMARY_PRIORITY } from '../summary/summary.service';
import { PHOTO_PROMPT_VERSION, SUMMARY_PROMPT_VERSION } from '../summary/summary-text';
import { RetentionService } from './retention.service';
import { TrashService } from './trash.service';

const ABANDONED_UPLOAD_MS = 60 * 60_000;
const OUTAGE_CODES = ['OCR_UNAVAILABLE'];
const OUTAGE_RETRY_MINUTES = 10;
const OUTAGE_MAX_JOBS = 20;
const EMBED_MAX_JOBS = 5;
const CLASSIFY_MAX_JOBS = 5;
const EXTRACT_MAX_JOBS = 5;
const SEARCH_INDEX_BATCH = 500;
const CHUNK_BACKFILL_DOCUMENTS = 20;
const ORPHAN_QUESTION_MINUTES = 2;
const MATERIALIZE_AHEAD_DAYS = 80;

@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ObjectStorage) private readonly storage: ObjectStorage,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(FileVault) private readonly vault: FileVault,
    @Inject(TrashService) private readonly trash: TrashService,
    @Inject(API_CONFIG) private readonly config: { ocr: OcrConfig; ai: AiConfig },
  ) {}

  async sweepAbandonedUploads(): Promise<number> {
    const stale = await this.prisma.fileCopy.findMany({
      where: { state: 'UPLOADING', createdAt: { lt: new Date(Date.now() - ABANDONED_UPLOAD_MS) } },
      take: 100, select: { id: true, storageKey: true, documentId: true, versionId: true },
    });
    let removed = 0;
    for (const copy of stale) {
      try {
        await this.storage.delete(copy.storageKey);
        await this.prisma.$transaction(async (transaction) => {
          const gone = await transaction.fileCopy.deleteMany({ where: { id: copy.id, state: 'UPLOADING' } });
          if (!gone.count) return;
          const others = await transaction.fileCopy.count({ where: { documentId: copy.documentId } });
          const versions = await transaction.documentVersion.count({ where: { documentId: copy.documentId } });
          if (others === 0 && versions === 1) {
            await transaction.aIJob.deleteMany({ where: { documentId: copy.documentId } });
            await transaction.documentVersion.deleteMany({ where: { id: copy.versionId } });
            await transaction.document.deleteMany({ where: { id: copy.documentId } });
          }
          removed++;
        });
      } catch {
        this.logger.warn(`Chưa dọn được upload bị bỏ dở (copy ${copy.id}).`);
      }
    }
    return removed;
  }

  async resumeParsing(limit = 100): Promise<{ queued: number; failed: number }> {
    const version = parserVersion(Boolean(this.config.ocr.baseUrl));
    await this.prisma.$executeRaw`
      UPDATE "DocumentVersion" v
      SET "parseState" = 'PENDING', "parseErrorCode" = NULL, "updatedAt" = now()
      WHERE v."id" IN (
        SELECT u."id" FROM "DocumentVersion" u
        WHERE u."parseState" = 'UNSUPPORTED' AND u."parserVersion" IS DISTINCT FROM ${version}
          AND EXISTS (SELECT 1 FROM "FileCopy" c WHERE c."versionId" = u."id" AND c."state" = 'AVAILABLE')
          AND NOT EXISTS (
            SELECT 1 FROM "AIJob" a WHERE a."versionId" = u."id" AND a."kind" = 'PARSE' AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
        ORDER BY u."createdAt"
        LIMIT ${limit})`;
    const dead = await this.prisma.$executeRaw`
      WITH latest AS (
        SELECT DISTINCT ON (a."versionId") a."versionId", a."status", a."lastErrorCode"
        FROM "AIJob" a JOIN "DocumentVersion" u ON u."id" = a."versionId"
        WHERE a."kind" = 'PARSE' AND u."parseState" IN ('PENDING', 'PROCESSING')
        ORDER BY a."versionId", a."createdAt" DESC, a."id" DESC)
      UPDATE "DocumentVersion" v
      SET "parseState" = 'FAILED', "parseErrorCode" = COALESCE(j."lastErrorCode", 'PARSE_FAILED'), "updatedAt" = now()
      FROM latest j
      WHERE j."versionId" = v."id" AND j."status" = 'DEAD'
        AND v."parseState" IN ('PENDING', 'PROCESSING')
        AND NOT EXISTS (SELECT 1 FROM "FileCopy" c WHERE c."versionId" = v."id" AND c."state" = 'UPLOADING')
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'PARSE' AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))`;
    const lost = await this.prisma.$executeRaw`
      UPDATE "DocumentVersion" v
      SET "parseState" = 'FAILED', "parseErrorCode" = 'SOURCE_UNAVAILABLE', "updatedAt" = now()
      WHERE v."parseState" IN ('PENDING', 'PROCESSING') AND v."createdAt" < now() - interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM "FileCopy" c WHERE c."versionId" = v."id" AND c."state" IN ('UPLOADING', 'AVAILABLE'))`;
    await this.prisma.$executeRaw`
      UPDATE "DocumentVersion" v
      SET "parseState" = 'PENDING', "parseErrorCode" = NULL, "updatedAt" = now()
      WHERE v."id" IN (
        SELECT u."id" FROM "DocumentVersion" u
        JOIN "Document" d ON d."id" = u."documentId" AND d."deletedAt" IS NULL
        WHERE u."parseState" = 'FAILED' AND u."parseErrorCode" = ANY(${[...OUTAGE_CODES]})
          AND u."updatedAt" < now() - make_interval(mins => ${OUTAGE_RETRY_MINUTES}::int)
          AND EXISTS (SELECT 1 FROM "FileCopy" c WHERE c."versionId" = u."id" AND c."state" = 'AVAILABLE')
          AND NOT EXISTS (
            SELECT 1 FROM "AIJob" a WHERE a."versionId" = u."id" AND a."kind" = 'PARSE' AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
          AND (SELECT count(*) FROM "AIJob" a WHERE a."versionId" = u."id" AND a."kind" = 'PARSE') < ${OUTAGE_MAX_JOBS}
        ORDER BY u."updatedAt"
        LIMIT ${limit})`;
    const queued = await this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "documentId", "versionId", "idempotencyKey", "maxAttempts", "updatedAt")
      SELECT v."userId", 'PARSE', v."documentId", v."id",
        'parse:' || v."id" || ':' || c."id" || ':' || ${version} || CASE WHEN n."total" = 0 THEN '' ELSE ':r' || n."total"::text END, 3, now()
      FROM "DocumentVersion" v
      JOIN "Document" d ON d."id" = v."documentId" AND d."deletedAt" IS NULL
      JOIN LATERAL (
        SELECT "id" FROM "FileCopy" WHERE "versionId" = v."id" AND "state" = 'AVAILABLE' ORDER BY "createdAt" DESC LIMIT 1
      ) c ON true
      JOIN LATERAL (
        SELECT count(*) AS "total" FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'PARSE'
      ) n ON true
      WHERE v."parseState" = 'PENDING'
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'PARSE' AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
      ORDER BY v."createdAt"
      LIMIT ${limit}
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
    return { queued, failed: dead + lost };
  }

  async resumeSummaries(limit = 50): Promise<number> {
    await this.prisma.$executeRaw`
      INSERT INTO "Summary" ("userId", "documentId", "versionId", "updatedAt")
      SELECT v."userId", v."documentId", v."id", now()
      FROM "DocumentVersion" v
      JOIN "Document" d ON d."id" = v."documentId" AND d."deletedAt" IS NULL
      WHERE v."number" = (SELECT max(w."number") FROM "DocumentVersion" w WHERE w."documentId" = v."documentId")
        AND ((v."parseState" = 'SUCCEEDED' AND EXISTS (SELECT 1 FROM "DocumentChunk" c WHERE c."versionId" = v."id"))
          OR (v."parseState" = 'UNSUPPORTED' AND v."parseErrorCode" = 'IMAGE_NO_TEXT'
            AND EXISTS (SELECT 1 FROM "FileCopy" f WHERE f."versionId" = v."id" AND f."kind" = 'ENCRYPTED_COPY' AND f."state" = 'AVAILABLE')))
        AND NOT EXISTS (SELECT 1 FROM "Summary" s WHERE s."versionId" = v."id")
      ORDER BY v."createdAt"
      LIMIT ${limit}
      ON CONFLICT ("versionId") DO NOTHING`;
    return this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "documentId", "versionId", "idempotencyKey", "priority", "maxAttempts", "updatedAt")
      SELECT s."userId", 'SUMMARIZE', s."documentId", s."versionId",
        'summarize:' || s."versionId" || ':' || ${SUMMARY_PROMPT_VERSION} || ':' || ${PHOTO_PROMPT_VERSION} || ':r' || n."total"::text, ${SUMMARY_PRIORITY}, ${SUMMARY_ATTEMPTS}, now()
      FROM "Summary" s
      JOIN "Document" d ON d."id" = s."documentId" AND d."deletedAt" IS NULL
      JOIN LATERAL (
        SELECT count(*) AS "total" FROM "AIJob" a WHERE a."versionId" = s."versionId" AND a."kind" = 'SUMMARIZE'
      ) n ON true
      WHERE s."status" = 'PENDING'
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."versionId" = s."versionId" AND a."kind" = 'SUMMARIZE' AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
      ORDER BY s."createdAt"
      LIMIT ${limit}
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
  }

  async resumeEmbeddings(limit = 50): Promise<number> {
    const model = this.config.ai.embedModel;
    if (!model) return 0;
    const embeds = await this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "documentId", "versionId", "idempotencyKey", "priority", "maxAttempts", "updatedAt")
      SELECT v."userId", 'EMBED', v."documentId", v."id", 'embed:' || v."id" || ':' || md5(${model}) || ':r' || n."total"::text,
        ${EMBED_PRIORITY}, ${EMBED_ATTEMPTS}, now()
      FROM "DocumentVersion" v
      JOIN "Document" d ON d."id" = v."documentId" AND d."deletedAt" IS NULL
      JOIN LATERAL (
        SELECT count(*) AS "total",
          count(*) FILTER (WHERE a."status" = 'DEAD' AND a."idempotencyKey" LIKE 'embed:' || v."id" || ':' || md5(${model}) || ':%') AS "dead"
        FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'EMBED'
      ) n ON true
      WHERE v."number" = (SELECT max(w."number") FROM "DocumentVersion" w WHERE w."documentId" = v."documentId")
        AND n."dead" < ${EMBED_MAX_JOBS}
        AND NOT EXISTS (SELECT 1 FROM "DocumentEmbedding" e WHERE e."versionId" = v."id" AND e."model" = ${model})
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."documentId" = d."id" AND a."kind" IN ('PARSE', 'SUMMARIZE', 'EMBED')
            AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
        AND (EXISTS (SELECT 1 FROM "Summary" s WHERE s."versionId" = v."id" AND s."status" = 'READY')
          OR (d."organizeRequestedAt" IS NOT NULL AND v."parseState" IN ('SUCCEEDED', 'FAILED', 'UNSUPPORTED')
            AND NOT EXISTS (SELECT 1 FROM "Summary" s WHERE s."versionId" = v."id" AND s."status" = 'PENDING')))
      ORDER BY v."createdAt"
      LIMIT ${limit}
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
    const organize = await this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "idempotencyKey", "priority", "maxAttempts", "updatedAt")
      SELECT u."userId", 'ORGANIZE', 'organize:' || u."userId" || ':' || gen_random_uuid(), ${ORGANIZE_PRIORITY}, ${ORGANIZE_ATTEMPTS}, now()
      FROM (
        SELECT DISTINCT d."userId" FROM "Document" d
        JOIN "DocumentEmbedding" e ON e."documentId" = d."id" AND e."model" = ${model}
        WHERE d."organizeRequestedAt" IS NOT NULL AND d."deletedAt" IS NULL
      ) u
      WHERE NOT EXISTS (
        SELECT 1 FROM "AIJob" a WHERE a."userId" = u."userId" AND a."kind" = 'ORGANIZE' AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
    const chunks = await this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "documentId", "versionId", "payload", "idempotencyKey", "priority", "maxAttempts", "updatedAt")
      SELECT v."userId", 'EMBED', v."documentId", v."id", ${JSON.stringify({ scope: CHUNK_SCOPE })}::jsonb,
        'embed-chunks:' || v."id" || ':' || md5(${model}) || ':r' || n."total"::text, ${EMBED_PRIORITY}, ${EMBED_ATTEMPTS}, now()
      FROM "DocumentVersion" v
      JOIN "Document" d ON d."id" = v."documentId" AND d."deletedAt" IS NULL
      JOIN LATERAL (
        SELECT count(*) AS "total",
          count(*) FILTER (WHERE a."status" = 'DEAD' AND a."idempotencyKey" LIKE 'embed-chunks:' || v."id" || ':' || md5(${model}) || ':%') AS "dead"
        FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'EMBED'
      ) n ON true
      WHERE v."number" = (SELECT max(w."number") FROM "DocumentVersion" w WHERE w."documentId" = v."documentId")
        AND v."parseState" = 'SUCCEEDED'
        AND n."dead" < ${EMBED_MAX_JOBS}
        AND EXISTS (
          SELECT 1 FROM (
            SELECT c."id" FROM "DocumentChunk" c WHERE c."versionId" = v."id" ORDER BY c."ordinal" LIMIT ${EMBED_MAX_CHUNKS}
          ) c WHERE NOT EXISTS (SELECT 1 FROM "ChunkEmbedding" e WHERE e."chunkId" = c."id" AND e."model" = ${model}))
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."documentId" = d."id" AND a."kind" IN ('PARSE', 'SUMMARIZE', 'EMBED')
            AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
      ORDER BY v."createdAt"
      LIMIT ${CHUNK_BACKFILL_DOCUMENTS}
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
    return embeds + organize + chunks;
  }

  async resumeClassifications(limit = 50): Promise<number> {
    return this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "documentId", "versionId", "idempotencyKey", "priority", "maxAttempts", "updatedAt")
      SELECT v."userId", 'CLASSIFY', v."documentId", v."id",
        'classify:' || v."id" || ':' || ${CLASSIFY_PROMPT_VERSION} || ':r' || n."total"::text, ${CLASSIFY_PRIORITY}, ${CLASSIFY_ATTEMPTS}, now()
      FROM "DocumentVersion" v
      JOIN "Document" d ON d."id" = v."documentId" AND d."deletedAt" IS NULL AND d."typeCode" IS NULL
      JOIN LATERAL (
        SELECT count(*) AS "total" FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'CLASSIFY'
      ) n ON true
      WHERE v."number" = (SELECT max(w."number") FROM "DocumentVersion" w WHERE w."documentId" = v."documentId")
        AND v."parseState" = 'SUCCEEDED'
        AND n."total" < ${CLASSIFY_MAX_JOBS}
        AND EXISTS (SELECT 1 FROM "DocumentChunk" c WHERE c."versionId" = v."id")
        AND NOT EXISTS (SELECT 1 FROM "ExtractedMetadata" m WHERE m."documentId" = d."id")
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."documentId" = d."id" AND a."kind" IN ('PARSE', 'CLASSIFY')
            AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
      ORDER BY v."createdAt"
      LIMIT ${limit}
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
  }

  async resumeExtractions(limit = 50): Promise<number> {
    return this.prisma.$executeRaw`
      INSERT INTO "AIJob" ("userId", "kind", "documentId", "versionId", "payload", "idempotencyKey", "priority", "maxAttempts", "updatedAt")
      SELECT v."userId", 'EXTRACT', v."documentId", v."id", jsonb_build_object('typeCode', d."typeCode"),
        'extract:' || v."id" || ':' || d."typeCode" || ':' || ${EXTRACT_PROMPT_VERSION} || ':r' || n."total"::text, ${EXTRACT_PRIORITY}, ${EXTRACT_ATTEMPTS}, now()
      FROM "DocumentVersion" v
      JOIN "Document" d ON d."id" = v."documentId" AND d."deletedAt" IS NULL AND d."typeCode" IS NOT NULL AND d."typeCode" <> ${OTHER_TYPE}
      JOIN "DocumentType" t ON t."code" = d."typeCode" AND t."isActive"
      JOIN LATERAL (
        SELECT count(*) AS "total" FROM "AIJob" a WHERE a."versionId" = v."id" AND a."kind" = 'EXTRACT'
      ) n ON true
      WHERE v."number" = (SELECT max(w."number") FROM "DocumentVersion" w WHERE w."documentId" = v."documentId")
        AND v."parseState" = 'SUCCEEDED'
        AND n."total" < ${EXTRACT_MAX_JOBS}
        AND EXISTS (SELECT 1 FROM "DocumentChunk" c WHERE c."versionId" = v."id")
        AND NOT EXISTS (SELECT 1 FROM "ExtractedMetadata" m WHERE m."versionId" = v."id" OR (m."documentId" = d."id" AND m."status" = 'CONFIRMED'))
        AND NOT EXISTS (
          SELECT 1 FROM "AIJob" a WHERE a."documentId" = d."id" AND a."kind" IN ('PARSE', 'CLASSIFY', 'EXTRACT')
            AND a."status" IN ('QUEUED', 'RUNNING', 'FAILED'))
      ORDER BY v."createdAt"
      LIMIT ${limit}
      ON CONFLICT ("idempotencyKey") DO NOTHING`;
  }

  async resumeSearchIndex(limit = SEARCH_INDEX_BATCH): Promise<number> {
    const stale = await staleSearchDocuments(this.prisma, limit);
    const byUser = new Map<string, string[]>();
    for (const row of stale) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.id]);
    let refreshed = 0;
    for (const [userId, ids] of byUser) {
      refreshed += await this.prisma.$transaction(async (transaction) => {
        await lockUserFiles(transaction, userId);
        return refreshSearch(transaction, userId, ids);
      });
    }
    return refreshed;
  }

  async rewrapKeys(limit = 200): Promise<number> {
    const active = this.vault.activeKekId;
    const copies = await this.prisma.fileCopy.findMany({
      where: { state: { in: ['UPLOADING', 'AVAILABLE'] }, encryptionKeyRef: { not: null }, NOT: { encryptionKeyRef: { startsWith: `w1.${active}.` } } },
      take: limit, select: { id: true, userId: true, encryptionKeyRef: true },
    });
    let rewrapped = 0;
    for (const copy of copies) {
      try {
        const next = this.vault.rewrap(copy.encryptionKeyRef!, { copyId: copy.id, userId: copy.userId });
        if (!next) continue;
        const result = await this.prisma.fileCopy.updateMany({
          where: { id: copy.id, encryptionKeyRef: copy.encryptionKeyRef },
          data: { encryptionKeyRef: next, revision: { increment: 1 } },
        });
        rewrapped += result.count;
      } catch {
        this.logger.error(`Không bọc lại được khóa dữ liệu (copy ${copy.id}); kiểm tra FILE_KEKS còn khóa cũ.`);
      }
    }
    return rewrapped;
  }

  async resumeQuestions(limit = 200): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE "Question" q
      SET "status" = 'FAILED', "errorCode" = 'AI_UNAVAILABLE', "answer" = NULL, "draftAnswer" = NULL, "updatedAt" = now()
      WHERE q."id" IN (
        SELECT p."id" FROM "Question" p
        WHERE p."status" = 'PENDING' AND p."updatedAt" < now() - ${ORPHAN_QUESTION_MINUTES}::int * interval '1 minute'
          AND NOT EXISTS (
            SELECT 1 FROM "AIJob" j
            WHERE j."userId" = p."userId" AND j."kind" = 'ANSWER' AND j."status" IN ('QUEUED', 'RUNNING', 'FAILED')
              AND j."payload"->>'questionId' = p."id"::text)
        LIMIT ${limit})`;
  }

  async materializeActions(limit = 100, now = new Date()): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ id: string; userId: string }[]>`
      SELECT a."id", a."userId"
      FROM "Action" a
      JOIN "Obligation" o ON o."id" = a."obligationId" AND o."userId" = a."userId"
      JOIN "Document" d ON d."id" = o."documentId" AND d."userId" = o."userId"
      WHERE a."recurrence" IS NOT NULL AND a."status" = 'ACTIVE' AND o."status" = 'ACTIVE'
        AND d."deletedAt" IS NULL AND d."purgedAt" IS NULL
        AND (a."materializedUntil" IS NULL OR a."materializedUntil" < current_date + ${MATERIALIZE_AHEAD_DAYS}::int)
      ORDER BY a."materializedUntil" ASC NULLS FIRST, a."id"
      LIMIT ${limit}`;
    const byUser = new Map<string, string[]>();
    for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.id]);
    let done = 0;
    for (const [userId, ids] of byUser) {
      try {
        done += await this.prisma.$transaction(async (transaction) => {
          await lockUserFiles(transaction, userId);
          const actions = await transaction.action.findMany({
            where: { userId, id: { in: ids }, status: 'ACTIVE', recurrence: { not: null }, obligation: { status: 'ACTIVE', document: { deletedAt: null, purgedAt: null } } },
            select: ACTION_SCHEDULE_SELECT,
          });
          const integrations = await activeIntegrations(transaction, userId);
          for (const action of actions) await materializeAction(transaction, action, integrations, now);
          return actions.length;
        });
      } catch {
        this.logger.warn('Không sinh tiếp được lịch nhắc của một tài khoản; sẽ thử lại ở vòng sau.');
      }
    }
    return done;
  }

  async runOnce(): Promise<{ trashPurged: number; deleted: number; removed: number; abandoned: number; rewrapped: number; parseQueued: number; parseFailed: number; summaryQueued: number; embedQueued: number; classifyQueued: number; extractQueued: number; searchIndexed: number; questionsFailed: number; actionsMaterialized: number }> {
    const trashPurged = await this.trash.purgeExpired();
    const { deleted } = await this.retention.deletePendingBlobs();
    const removed = await this.retention.sweepPurged();
    const abandoned = await this.sweepAbandonedUploads();
    const rewrapped = await this.rewrapKeys();
    const parse = await this.resumeParsing();
    const summaryQueued = await this.resumeSummaries();
    const embedQueued = await this.resumeEmbeddings();
    const classifyQueued = await this.resumeClassifications();
    const extractQueued = await this.resumeExtractions();
    const searchIndexed = await this.resumeSearchIndex();
    const questionsFailed = await this.resumeQuestions();
    const actionsMaterialized = await this.materializeActions();
    return {
      trashPurged, deleted, removed, abandoned, rewrapped, parseQueued: parse.queued, parseFailed: parse.failed, summaryQueued, embedQueued, classifyQueued, extractQueued, searchIndexed, questionsFailed, actionsMaterialized,
    };
  }
}
