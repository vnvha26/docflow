import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { fieldError } from '../common/field-error';
import { validateJson } from '../ai/json-schema';
import { ParseState, Prisma, SummaryStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AiError, AiGateway } from '../ai/ai-gateway';
import { FileVault } from '../crypto/file-vault.service';
import { lockUserFiles } from '../database/locks';
import { refreshSearch } from '../search/search-index';
import { PrismaService } from '../database/prisma.service';
import { IMAGE_MIME_TYPES } from '../documents/file-type';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { DocumentUnavailableError, RetentionService } from '../retention/retention.service';
import { ObjectStorage } from '../storage/object-storage';
import { readOriginal } from '../storage/read-original';
import { queueEmbed } from '../organize/embed.service';
import {
  cleanOutput, cleanPhoto, joinChunks, MERGE_INSTRUCTIONS, mergeInput, partInstructions, PHOTO_INSTRUCTIONS, PHOTO_MAX_BYTES,
  PHOTO_DETAILS_SCHEMA, PHOTO_PROMPT_VERSION, PHOTO_SCHEMA, PHOTO_TEXT_LIMIT, PhotoDetails, PhotoOutput, splitText, SUMMARY_INSTRUCTIONS, SUMMARY_MAX_PARTS,
  SUMMARY_PROMPT_VERSION, SUMMARY_SCHEMA, SummaryOutput,
} from './summary-text';

const SUMMARY_LEASE_SECONDS = 300;
export const SUMMARY_PRIORITY = -1;
export const SUMMARY_ATTEMPTS = 3;

interface Target { userId: string; documentId: string; versionId: string }
interface VersionInfo { id: string; mimeType: string; parseState: ParseState; parseErrorCode: string | null; charCount: number | null }

export const isPhoto = (version: Pick<VersionInfo, 'mimeType' | 'parseState' | 'parseErrorCode' | 'charCount'>) =>
  IMAGE_MIME_TYPES.includes(version.mimeType) && (
    (version.parseState === 'UNSUPPORTED' && version.parseErrorCode === 'IMAGE_NO_TEXT')
    || (version.parseState === 'SUCCEEDED' && (version.charCount ?? 0) < PHOTO_TEXT_LIMIT));

export interface SummaryView {
  status: SummaryStatus | 'NONE';
  text: string | null;
  keyPoints: string[];
  details: PhotoDetails | null;
  partial: boolean;
  problem: string | null;
  canRequest: boolean;
  editedAt: Date | null;
  updatedAt: Date | null;
}

export interface SummaryEdit { text: string; keyPoints?: string[]; details?: Record<string, unknown> | null; expectedUpdatedAt: string | null }

export const SUMMARY_CHANGED = 'Tóm tắt vừa được cập nhật ở nơi khác. Hãy đóng rồi mở lại để xem bản mới trước khi sửa.';

export async function queueSummary(db: Prisma.TransactionClient, jobs: JobQueue, target: Target, idempotencyKey: string): Promise<void> {
  const reset = {
    status: 'PENDING' as const, text: null, keyPoints: [], details: Prisma.DbNull, partial: false, errorCode: null, modelId: null, promptVersion: null,
    editedAt: null,
  };
  await db.summary.upsert({ where: { versionId: target.versionId }, create: { ...target }, update: reset });
  await jobs.enqueue(db, {
    userId: target.userId, kind: 'SUMMARIZE', documentId: target.documentId, versionId: target.versionId,
    idempotencyKey, priority: SUMMARY_PRIORITY, maxAttempts: SUMMARY_ATTEMPTS,
  });
}

const VERSION_SELECT = { id: true, mimeType: true, parseState: true, parseErrorCode: true, charCount: true } satisfies Prisma.DocumentVersionSelect;

@Injectable()
export class SummaryService {
  private readonly logger = new Logger(SummaryService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(ObjectStorage) private readonly storage: ObjectStorage,
    @Inject(FileVault) private readonly vault: FileVault,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (!job.documentId || !job.versionId) throw new Error('INVALID_JOB');
    const target = { userId: job.userId, documentId: job.documentId, versionId: job.versionId };
    const row = await this.prisma.summary.findFirst({
      where: { versionId: target.versionId, documentId: target.documentId, userId: target.userId, document: { deletedAt: null } },
      select: { status: true, version: { select: VERSION_SELECT } },
    });
    if (row?.status !== 'PENDING') return;
    if (isPhoto(row.version)) {
      await this.describe(target, job);
      return;
    }
    const chunks = await this.prisma.documentChunk.findMany({
      where: { versionId: target.versionId, userId: target.userId }, orderBy: { ordinal: 'asc' },
      select: { content: true, charStart: true, charEnd: true },
    });
    if (!chunks.length) {
      await this.fail(target, 'NO_TEXT', job);
      return;
    }
    const parts = splitText(joinChunks(chunks), this.ai.maxInputChars);
    const partial = parts.length > SUMMARY_MAX_PARTS;
    const { output, model } = await this.summarize(parts.slice(0, SUMMARY_MAX_PARTS), job);
    if (!await this.jobs.extend(job, SUMMARY_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    await this.write(target, job, {
      status: 'READY', text: output.summary, keyPoints: output.keyPoints, details: Prisma.DbNull, partial, errorCode: null,
      modelId: model.slice(0, 128), promptVersion: SUMMARY_PROMPT_VERSION,
    });
  }

  async markFailed(job: ClaimedJob, code: string): Promise<void> {
    if (!job.documentId || !job.versionId) return;
    await this.fail({ userId: job.userId, documentId: job.documentId, versionId: job.versionId }, code);
  }

  async get(userId: string, documentId: string): Promise<SummaryView> {
    const version = await this.latest(this.prisma, userId, documentId);
    const row = await this.prisma.summary.findUnique({
      where: { versionId: version.id },
      select: { status: true, text: true, keyPoints: true, details: true, partial: true, errorCode: true, editedAt: true, updatedAt: true },
    });
    const canRequest = (!row || row.status === 'FAILED') && await this.hasSource(this.prisma, userId, version);
    if (!row) return { status: 'NONE', text: null, keyPoints: [], details: null, partial: false, problem: null, canRequest, editedAt: null, updatedAt: null };
    return {
      status: row.status, text: row.text,
      keyPoints: Array.isArray(row.keyPoints) ? row.keyPoints.filter((point): point is string => typeof point === 'string') : [],
      details: row.details && typeof row.details === 'object' && !Array.isArray(row.details) ? row.details as unknown as PhotoDetails : null,
      partial: row.partial, problem: row.errorCode, canRequest, editedAt: row.editedAt, updatedAt: row.updatedAt,
    };
  }

  async edit(userId: string, documentId: string, change: SummaryEdit): Promise<SummaryView> {
    const text = change.text.trim();
    if (!text) throw fieldError('text', 'Tóm tắt không được để trống.');
    const keyPoints = (change.keyPoints ?? []).map((point) => point.trim()).filter(Boolean);
    await this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const version = await this.latest(transaction, userId, documentId);
      let details: Prisma.InputJsonObject | typeof Prisma.DbNull = Prisma.DbNull;
      if (change.details) {
        if (!isPhoto(version)) throw fieldError('details', 'Chỉ ảnh mới có thông tin mô tả ảnh.');
        if (validateJson(PHOTO_DETAILS_SCHEMA, change.details).length) throw fieldError('details', 'Thông tin ảnh không hợp lệ.');
        details = change.details as Prisma.InputJsonObject;
      }
      const row = await transaction.summary.findUnique({ where: { versionId: version.id }, select: { updatedAt: true } });
      if ((row?.updatedAt.toISOString() ?? null) !== change.expectedUpdatedAt) throw new ConflictException(SUMMARY_CHANGED);
      const data = {
        status: 'READY' as const, text, keyPoints, details, errorCode: null, editedAt: new Date(),
      };
      await transaction.summary.upsert({
        where: { versionId: version.id }, create: { userId, documentId, versionId: version.id, ...data }, update: data,
      });
      await this.jobs.cancel(transaction, { userId, kinds: ['SUMMARIZE'], documentId });
      await refreshSearch(transaction, userId, [documentId]);
      await queueEmbed(transaction, this.jobs, { userId, documentId, versionId: version.id }, `embed:${version.id}:${randomUUID()}`);
    });
    return this.get(userId, documentId);
  }

  async request(userId: string, documentId: string): Promise<SummaryView> {
    await this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const version = await this.latest(transaction, userId, documentId);
      const row = await transaction.summary.findUnique({ where: { versionId: version.id }, select: { status: true } });
      if (row && row.status !== 'FAILED') return;
      if (version.parseState !== 'SUCCEEDED' && !isPhoto(version)) {
        throw new ConflictException('Tài liệu chưa đọc được nội dung nên chưa tóm tắt được.');
      }
      if (!await this.hasSource(transaction, userId, version)) {
        throw new ConflictException(isPhoto(version) ? 'Ảnh không còn bản gốc để mô tả.' : 'Tài liệu không còn nội dung chữ để tóm tắt.');
      }
      const prompt = isPhoto(version) ? PHOTO_PROMPT_VERSION : SUMMARY_PROMPT_VERSION;
      await queueSummary(transaction, this.jobs, { userId, documentId, versionId: version.id }, `summarize:${version.id}:${prompt}:${randomUUID()}`);
    });
    return this.get(userId, documentId);
  }

  private async latest(db: Prisma.TransactionClient, userId: string, documentId: string): Promise<VersionInfo> {
    const document = await db.document.findFirst({
      where: { id: documentId, userId, deletedAt: null },
      select: { versions: { orderBy: { number: 'desc' }, take: 1, select: VERSION_SELECT } },
    });
    const version = document?.versions[0];
    if (!version) throw new NotFoundException('Không tìm thấy tài liệu.');
    return version;
  }

  private async hasSource(db: Prisma.TransactionClient, userId: string, version: VersionInfo): Promise<boolean> {
    if (isPhoto(version)) return Boolean(await this.original(db, userId, version.id));
    return version.parseState === 'SUCCEEDED' && await db.documentChunk.count({ where: { versionId: version.id, userId } }) > 0;
  }

  private original(db: Prisma.TransactionClient, userId: string, versionId: string) {
    return db.fileCopy.findFirst({
      where: {
        versionId, userId, kind: 'ENCRYPTED_COPY', state: 'AVAILABLE', encryptionKeyRef: { not: null },
        document: { deletedAt: null, originalTrashedAt: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, storageKey: true, encryptionKeyRef: true, version: { select: { mimeType: true, byteSize: true } } },
    });
  }

  private async describe(target: Target, job: ClaimedJob): Promise<void> {
    const copy = await this.original(this.prisma, target.userId, target.versionId);
    if (!copy?.encryptionKeyRef) {
      await this.fail(target, 'NO_SOURCE', job);
      return;
    }
    const bytes = Number(copy.version.byteSize);
    if (bytes > PHOTO_MAX_BYTES) {
      await this.fail(target, 'IMAGE_TOO_LARGE', job);
      return;
    }
    if (!await this.jobs.extend(job, SUMMARY_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const file = await readOriginal(this.storage, this.vault, copy.storageKey, copy.encryptionKeyRef,
      { copyId: copy.id, userId: target.userId }, bytes);
    let result: { value: PhotoOutput; model: string };
    try {
      result = await this.ai.complete<PhotoOutput>({
        name: 'photo', instructions: PHOTO_INSTRUCTIONS, images: [{ mimeType: copy.version.mimeType, data: file }], schema: PHOTO_SCHEMA,
      });
    } finally {
      file.fill(0);
    }
    const { summary, details } = cleanPhoto(result.value);
    if (!summary) throw new AiError('AI_BAD_OUTPUT', 'mô tả rỗng');
    if (!await this.jobs.extend(job, SUMMARY_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    await this.write(target, job, {
      status: 'READY', text: summary, keyPoints: [], details: details as unknown as Prisma.InputJsonObject, partial: false, errorCode: null,
      modelId: result.model.slice(0, 128), promptVersion: PHOTO_PROMPT_VERSION,
    });
  }

  private async summarize(parts: readonly string[], job: ClaimedJob): Promise<{ output: SummaryOutput; model: string }> {
    if (parts.length === 1) return this.ask(SUMMARY_INSTRUCTIONS, parts[0], job);
    const pieces: SummaryOutput[] = [];
    for (const [index, part] of parts.entries()) pieces.push((await this.ask(partInstructions(index, parts.length), part, job)).output);
    let input = mergeInput(pieces);
    if (input.length > this.ai.maxInputChars) input = mergeInput(pieces.map((piece) => ({ summary: piece.summary, keyPoints: [] })));
    return this.ask(MERGE_INSTRUCTIONS, input.slice(0, this.ai.maxInputChars), job);
  }

  private async ask(instructions: string, document: string, job: ClaimedJob): Promise<{ output: SummaryOutput; model: string }> {
    if (!await this.jobs.extend(job, SUMMARY_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const result = await this.ai.complete<SummaryOutput>({ name: 'summary', instructions, document, schema: SUMMARY_SCHEMA });
    const output = cleanOutput(result.value);
    if (!output.summary) throw new AiError('AI_BAD_OUTPUT', 'tóm tắt rỗng');
    return { output, model: result.model };
  }

  private async fail(target: Target, code: string, job?: ClaimedJob): Promise<void> {
    await this.write(target, job, {
      status: 'FAILED', text: null, keyPoints: [], details: Prisma.DbNull, partial: false, errorCode: code.slice(0, 64), modelId: null, promptVersion: null,
    });
  }

  private async write(target: Target, job: ClaimedJob | undefined, data: Prisma.SummaryUpdateManyMutationInput): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      try {
        await this.retention.assertMayStore(transaction, target.userId, target.documentId);
      } catch (error) {
        if (error instanceof DocumentUnavailableError) return;
        throw error;
      }
      if (job && !await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const saved = await transaction.summary.updateMany({
        where: { versionId: target.versionId, documentId: target.documentId, userId: target.userId, status: 'PENDING' }, data,
      });
      if (saved.count) await refreshSearch(transaction, target.userId, [target.documentId]);
      if (saved.count) await queueEmbed(transaction, this.jobs, target, `embed:${target.versionId}:${randomUUID()}`);
      if (saved.count) this.logger.log(`Tóm tắt version ${target.versionId}: ${data.status}${data.errorCode ? ` (${String(data.errorCode)})` : ''}.`);
    });
  }
}
