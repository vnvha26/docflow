import { BadRequestException, ConflictException, HttpStatus, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ExtractionStatus, JobKind, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { fieldError } from '../common/field-error';
import { lockUserFiles } from '../database/locks';
import { refreshSearch } from '../search/search-index';
import { PrismaService } from '../database/prisma.service';
import { FieldDescriptor, FieldSchema, OTHER_TYPE } from '../document-types/document-types';
import { JobQueue } from '../jobs/job-queue.service';
import { obligationDrafts } from '../obligations/obligation-rules';
import { syncObligations } from '../obligations/obligation-sync';
import { addDays, occurrences, safeTimezone, todayIn } from '../obligations/schedule';
import { queueClassify } from './classify.service';
import { extractKey, queueExtract } from './extract.service';
import { FieldValue } from './field-schema';
import { checkFields, headline, readFields } from './review-fields';

type Tx = Prisma.TransactionClient;
const AI_JOBS: JobKind[] = ['CLASSIFY', 'EXTRACT'];
const CHUNK_CHAR_LIMIT = 300_000;
const PREVIEW_DATES = 3;
const STALE_MESSAGE = 'Thông tin trích xuất vừa được cập nhật ở nơi khác. Vui lòng tải lại trước khi lưu.';
export const REVIEW_PAGE = 20;

export interface MetadataView {
  id: string;
  status: ExtractionStatus;
  typeCode: string | null;
  confidence: number | null;
  fields: Record<string, FieldValue>;
  evidence: Record<string, unknown>;
  confirmedFields: Record<string, FieldValue> | null;
  revision: string;
  modelId: string;
  createdAt: Date;
  confirmedAt: Date | null;
}

export interface PreviewAction {
  kind: string; title: string; amount: number | null; currency: string | null; recurrence: string | null;
  anchorDate: string; untilDate: string | null; leadMinutes: number[]; nextDates: string[];
}
export interface ObligationPreview {
  sourceKey: string; title: string; counterparty: string | null; startDate: string | null; endDate: string | null; actions: PreviewAction[];
}

export interface ObligationView {
  id: string; sourceKey: string; title: string; status: string; counterparty: string | null; startDate: string | null; endDate: string | null;
  actions: { id: string; kind: string; title: string; amount: number | null; currency: string | null; recurrence: string | null; leadMinutes: number[]; nextDue: string | null }[];
}

export interface ExtractionDetail {
  document: {
    id: string; title: string; typeCode: string | null; revision: string; mimeType: string; status: string; pageCount: number | null; originalAvailable: boolean;
  };
  extracting: boolean;
  pending: MetadataView | null;
  confirmed: MetadataView | null;
  chunks: { id: string; ordinal: number; content: string; pageFrom: number | null; pageTo: number | null; charStart: number; charEnd: number }[];
  chunksTruncated: boolean;
  obligations: ObligationView[];
}

export interface ReviewItem {
  metadataId: string; documentId: string; title: string; typeCode: string | null; confidence: number | null; createdAt: Date;
  mimeType: string; headline: string | null; filled: number; total: number; ungrounded: number;
}

export interface ReviewPage { items: ReviewItem[]; nextCursor: string | null; pendingCount: number }
export interface ConfirmInput { metadataId?: string | null; expectedRevision: string; typeCode: string; fields: Record<string, unknown>; disabledSources?: string[] }
export interface RejectInput { metadataId: string; expectedRevision: string }

const METADATA_SELECT = {
  id: true, status: true, typeCode: true, confidence: true, fields: true, evidence: true, confirmedFields: true, revision: true,
  modelId: true, createdAt: true, confirmedAt: true, versionId: true,
} satisfies Prisma.ExtractedMetadataSelect;
type MetadataRow = Prisma.ExtractedMetadataGetPayload<{ select: typeof METADATA_SELECT }>;

const iso = (value: Date | null): string | null => (value ? value.toISOString().slice(0, 10) : null);

function fieldsOf(schema: unknown): FieldDescriptor[] {
  const fields = schema && typeof schema === 'object' ? (schema as Partial<FieldSchema>).fields : undefined;
  return Array.isArray(fields) ? fields as FieldDescriptor[] : [];
}

function toMetadata(row: MetadataRow): MetadataView {
  const evidence = row.evidence && typeof row.evidence === 'object' && !Array.isArray(row.evidence) ? row.evidence as Record<string, unknown> : {};
  return {
    id: row.id, status: row.status, typeCode: row.typeCode, confidence: row.confidence === null ? null : Number(row.confidence),
    fields: readFields(row.fields), evidence, confirmedFields: row.confirmedFields === null ? null : readFields(row.confirmedFields),
    revision: row.revision.toString(), modelId: row.modelId, createdAt: row.createdAt, confirmedAt: row.confirmedAt,
  };
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const [time, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [string, string];
    const createdAt = new Date(time);
    if (Number.isNaN(createdAt.getTime()) || typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('bad');
    return { createdAt, id };
  } catch {
    throw fieldError('cursor', 'Con trỏ phân trang không hợp lệ.');
  }
}

@Injectable()
export class ReviewService {
  private readonly logger = new Logger(ReviewService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
  ) {}

  async queue(userId: string, options: { typeCode?: string; cursor?: string; limit?: number }): Promise<ReviewPage> {
    const limit = options.limit ?? REVIEW_PAGE;
    const after = options.cursor ? decodeCursor(options.cursor) : null;
    const base: Prisma.ExtractedMetadataWhereInput = { userId, status: 'PENDING', document: { deletedAt: null } };
    const rows = await this.prisma.extractedMetadata.findMany({
      where: {
        ...base, ...(options.typeCode ? { typeCode: options.typeCode } : {}),
        ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true, documentId: true, typeCode: true, confidence: true, createdAt: true, fields: true, evidence: true,
        document: { select: { title: true, versions: { orderBy: { number: 'desc' }, take: 1, select: { mimeType: true } } } },
      },
    });
    const page = rows.slice(0, limit);
    const pendingCount = await this.prisma.extractedMetadata.count({ where: base });
    return {
      items: page.map((row) => {
        const fields = readFields(row.fields);
        const evidence = row.evidence && typeof row.evidence === 'object' && !Array.isArray(row.evidence) ? row.evidence as Record<string, { grounded?: boolean; derived?: boolean }> : {};
        const filled = Object.keys(fields).filter((key) => fields[key] !== null);
        return {
          metadataId: row.id, documentId: row.documentId, title: row.document.title, typeCode: row.typeCode,
          confidence: row.confidence === null ? null : Number(row.confidence), createdAt: row.createdAt,
          mimeType: row.document.versions[0]?.mimeType ?? 'application/octet-stream', headline: headline(row.typeCode, fields),
          filled: filled.length, total: Object.keys(fields).length,
          ungrounded: filled.filter((key) => !evidence[key]?.grounded && !evidence[key]?.derived).length,
        };
      }),
      nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1].createdAt, page[page.length - 1].id) : null,
      pendingCount,
    };
  }

  async pendingCount(userId: string): Promise<number> {
    return this.prisma.extractedMetadata.count({ where: { userId, status: 'PENDING', document: { deletedAt: null } } });
  }

  async detail(userId: string, documentId: string): Promise<ExtractionDetail> {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, userId, deletedAt: null },
      select: {
        id: true, title: true, typeCode: true, revision: true, originalTrashedAt: true,
        versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true, mimeType: true, parseState: true, pageCount: true } },
        fileCopies: { where: { kind: 'ENCRYPTED_COPY', state: 'AVAILABLE' }, select: { versionId: true } },
        user: { select: { timezone: true } },
      },
    });
    const version = document?.versions[0];
    if (!document || !version) throw new NotFoundException('Không tìm thấy tài liệu.');
    const [pending, confirmed, extracting, chunkRows, obligations] = await Promise.all([
      this.prisma.extractedMetadata.findFirst({ where: { documentId, userId, status: 'PENDING' }, orderBy: { createdAt: 'desc' }, select: METADATA_SELECT }),
      this.prisma.extractedMetadata.findFirst({ where: { documentId, userId, status: 'CONFIRMED' }, select: METADATA_SELECT }),
      this.prisma.aIJob.count({ where: { userId, documentId, kind: { in: AI_JOBS }, status: { in: ['QUEUED', 'RUNNING', 'FAILED'] } } }),
      this.prisma.documentChunk.findMany({
        where: { userId, versionId: version.id }, orderBy: { ordinal: 'asc' },
        select: { id: true, ordinal: true, content: true, pageFrom: true, pageTo: true, charStart: true, charEnd: true },
      }),
      this.obligations(userId, documentId, safeTimezone(document.user.timezone)),
    ]);
    const evidenceChunks = new Set<string>();
    for (const row of [pending, confirmed]) {
      const evidence = row?.evidence && typeof row.evidence === 'object' && !Array.isArray(row.evidence) ? Object.values(row.evidence) : [];
      for (const item of evidence) {
        const chunkId = item && typeof item === 'object' && 'chunkId' in item ? (item as { chunkId: unknown }).chunkId : null;
        if (typeof chunkId === 'string') evidenceChunks.add(chunkId);
      }
    }
    let used = 0;
    let truncated = false;
    const chunks = chunkRows.filter((chunk) => {
      if (used + chunk.content.length <= CHUNK_CHAR_LIMIT) {
        used += chunk.content.length;
        return true;
      }
      truncated = true;
      return evidenceChunks.has(chunk.id);
    });
    return {
      document: {
        id: document.id, title: document.title, typeCode: document.typeCode, revision: document.revision.toString(), mimeType: version.mimeType,
        status: version.parseState, pageCount: version.pageCount,
        originalAvailable: document.originalTrashedAt === null && document.fileCopies.some((copy) => copy.versionId === version.id),
      },
      extracting: extracting > 0,
      pending: pending ? toMetadata(pending) : null,
      confirmed: confirmed ? toMetadata(confirmed) : null,
      chunks, chunksTruncated: truncated, obligations,
    };
  }

  private async obligations(userId: string, documentId: string, timezone: string): Promise<ObligationView[]> {
    const today = new Date(`${todayIn(timezone, new Date())}T00:00:00.000Z`);
    const rows = await this.prisma.obligation.findMany({
      where: { userId, documentId, status: { in: ['ACTIVE', 'NEEDS_REVIEW'] } }, orderBy: { sourceKey: 'asc' },
      select: {
        id: true, sourceKey: true, title: true, status: true, counterparty: true, startDate: true, endDate: true,
        actions: {
          where: { status: { in: ['ACTIVE', 'PAUSED'] } }, orderBy: { anchorDate: 'asc' },
          select: {
            id: true, kind: true, title: true, amount: true, currency: true, recurrence: true, leadMinutes: true,
            events: { where: { status: 'UPCOMING', dueDate: { gte: today } }, orderBy: { dueDate: 'asc' }, take: 1, select: { dueDate: true } },
          },
        },
      },
    });
    return rows.map((row) => ({
      id: row.id, sourceKey: row.sourceKey, title: row.title, status: row.status, counterparty: row.counterparty,
      startDate: iso(row.startDate), endDate: iso(row.endDate),
      actions: row.actions.map((action) => ({
        id: action.id, kind: action.kind, title: action.title, amount: action.amount === null ? null : Number(action.amount), currency: action.currency,
        recurrence: action.recurrence, leadMinutes: action.leadMinutes, nextDue: iso(action.events[0]?.dueDate ?? null),
      })),
    }));
  }

  private async activeType(db: Tx | PrismaService, typeCode: string) {
    const type = typeCode === OTHER_TYPE ? null : await db.documentType.findFirst({
      where: { code: typeCode, isActive: true }, select: { code: true, fieldSchema: true, schemaVersion: true },
    });
    if (!type) throw fieldError('typeCode', 'Chọn một loại tài liệu có thông tin cần lưu.');
    return { ...type, fields: fieldsOf(type.fieldSchema) };
  }

  async preview(userId: string, documentId: string, typeCode: string, input: Record<string, unknown>): Promise<ObligationPreview[]> {
    const document = await this.prisma.document.findFirst({ where: { id: documentId, userId, deletedAt: null }, select: { user: { select: { timezone: true } } } });
    if (!document) throw new NotFoundException('Không tìm thấy tài liệu.');
    const type = await this.activeType(this.prisma, typeCode);
    const today = todayIn(safeTimezone(document.user.timezone), new Date());
    const { values, errors } = checkFields(type.fields, input);
    for (const key of Object.keys(errors)) values[key] = null;
    return obligationDrafts(type.code, values, today).map((draft) => ({
      sourceKey: draft.sourceKey, title: draft.title, counterparty: draft.counterparty, startDate: draft.startDate, endDate: draft.endDate,
      actions: draft.actions.map((action) => ({
        ...action,
        nextDates: action.recurrence
          ? occurrences({ recurrence: action.recurrence, anchorDate: action.anchorDate, untilDate: action.untilDate }, today, addDays(today, 400)).slice(0, PREVIEW_DATES)
          : [action.anchorDate],
      })),
    }));
  }

  async run(userId: string, documentId: string, typeCode?: string): Promise<{ queued: 'CLASSIFY' | 'EXTRACT' }> {
    return this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const document = await transaction.document.findFirst({
        where: { id: documentId, userId, deletedAt: null },
        select: { versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true, parseState: true, _count: { select: { chunks: true } } } } },
      });
      const version = document?.versions[0];
      if (!document || !version) throw new NotFoundException('Không tìm thấy tài liệu.');
      if (version.parseState !== 'SUCCEEDED' || version._count.chunks === 0) {
        throw new ConflictException('Tài liệu này chưa có nội dung chữ để AI đọc. Bạn có thể nhập thông tin thủ công.');
      }
      if (await transaction.extractedMetadata.count({ where: { documentId, status: 'CONFIRMED' } })) {
        throw new ConflictException('Thông tin của tài liệu đã được xác nhận. Hãy sửa trực tiếp rồi lưu lại.');
      }
      const type = typeCode ? await this.activeType(transaction, typeCode) : null;
      await this.jobs.cancel(transaction, { userId, kinds: AI_JOBS, documentId });
      await transaction.extractedMetadata.updateMany({ where: { documentId, userId, status: 'PENDING' }, data: { status: 'SUPERSEDED', revision: { increment: 1 } } });
      const target = { userId, documentId, versionId: version.id };
      const suffix = `u${randomUUID()}`;
      if (type) {
        await transaction.document.update({ where: { id: documentId }, data: { typeCode: type.code, revision: { increment: 1 } } });
        await queueExtract(transaction, this.jobs, target, type.code, `${extractKey(version.id, type.code)}:${suffix}`);
        return { queued: 'EXTRACT' as const };
      }
      await queueClassify(transaction, this.jobs, target, `classify:${version.id}:${suffix}`);
      return { queued: 'CLASSIFY' as const };
    }, { maxWait: 10_000, timeout: 30_000 });
  }

  async confirm(userId: string, documentId: string, input: ConfirmInput): Promise<ExtractionDetail> {
    await this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const document = await transaction.document.findFirst({
        where: { id: documentId, userId, deletedAt: null },
        select: { revision: true, versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true } }, user: { select: { timezone: true } } },
      });
      const latest = document?.versions[0];
      if (!document || !latest) throw new NotFoundException('Không tìm thấy tài liệu.');
      const type = await this.activeType(transaction, input.typeCode);
      const { values, errors } = checkFields(type.fields, input.fields);
      if (Object.keys(errors).length) {
        throw new BadRequestException({ statusCode: HttpStatus.BAD_REQUEST, message: Object.values(errors), fieldErrors: errors });
      }
      let current: { id: string; versionId: string; typeCode: string | null } | null = null;
      if (input.metadataId) {
        const row = await transaction.extractedMetadata.findFirst({
          where: { id: input.metadataId, documentId, userId }, select: { id: true, versionId: true, status: true, revision: true, typeCode: true },
        });
        if (!row) throw new NotFoundException('Không tìm thấy thông tin trích xuất.');
        if (row.revision.toString() !== input.expectedRevision || (row.status !== 'PENDING' && row.status !== 'CONFIRMED')) throw new ConflictException(STALE_MESSAGE);
        current = row;
      } else {
        const open = await transaction.extractedMetadata.count({ where: { documentId, status: { in: ['PENDING', 'CONFIRMED'] } } });
        if (document.revision.toString() !== input.expectedRevision || open) throw new ConflictException(STALE_MESSAGE);
      }
      const now = new Date();
      const timezone = safeTimezone(document.user.timezone);
      const keep = current?.id ?? '00000000-0000-0000-0000-000000000000';
      await transaction.extractedMetadata.updateMany({
        where: { documentId, userId, status: 'CONFIRMED', id: { not: keep } }, data: { status: 'SUPERSEDED', confirmedAt: null, revision: { increment: 1 } },
      });
      await transaction.extractedMetadata.updateMany({
        where: { documentId, userId, status: 'PENDING', id: { not: keep } }, data: { status: 'SUPERSEDED', revision: { increment: 1 } },
      });
      const saved = values as Prisma.InputJsonObject;
      const retyped = current !== null && current.typeCode !== type.code;
      const metadata = current
        ? await transaction.extractedMetadata.update({
          where: { id: current.id },
          data: {
            status: 'CONFIRMED', typeCode: type.code, confirmedFields: saved, confirmedAt: now, schemaVersion: type.schemaVersion,
            ...(retyped ? { evidence: {}, confidence: null } : {}), revision: { increment: 1 },
          },
          select: { id: true, versionId: true },
        })
        : await transaction.extractedMetadata.create({
          data: {
            userId, documentId, versionId: latest.id, status: 'CONFIRMED', typeCode: type.code, fields: saved, evidence: {}, confirmedFields: saved,
            confirmedAt: now, modelId: 'manual', promptVersion: 'manual', schemaVersion: type.schemaVersion,
          },
          select: { id: true, versionId: true },
        });
      await transaction.document.update({ where: { id: documentId }, data: { typeCode: type.code, revision: { increment: 1 } } });
      await this.jobs.cancel(transaction, { userId, kinds: AI_JOBS, documentId });
      const disabled = new Set(input.disabledSources ?? []);
      const drafts = obligationDrafts(type.code, values, todayIn(timezone, now)).filter((draft) => !disabled.has(draft.sourceKey));
      const result = await syncObligations(transaction, {
        userId, documentId, versionId: metadata.versionId, metadataId: metadata.id, timezone, drafts, now,
      });
      await transaction.outboxEvent.create({
        data: {
          userId, aggregateType: 'Document', aggregateId: documentId, eventType: 'document.extraction_confirmed',
          payload: { metadataId: metadata.id, versionId: metadata.versionId, typeCode: type.code, obligationCount: drafts.length },
        },
      });
      await refreshSearch(transaction, userId, [documentId]);
      this.logger.log(`Xác nhận thông tin tài liệu ${documentId}: ${type.code}, ${result.obligations} nghĩa vụ, ${result.events} kỳ hạn, ${result.reminders} nhắc.`);
    }, { maxWait: 10_000, timeout: 30_000 });
    return this.detail(userId, documentId);
  }

  async reject(userId: string, documentId: string, input: RejectInput): Promise<ExtractionDetail> {
    await this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const live = await transaction.document.count({ where: { id: documentId, userId, deletedAt: null } });
      if (!live) throw new NotFoundException('Không tìm thấy tài liệu.');
      const row = await transaction.extractedMetadata.findFirst({ where: { id: input.metadataId, documentId, userId }, select: { status: true, revision: true } });
      if (!row) throw new NotFoundException('Không tìm thấy thông tin trích xuất.');
      if (row.status !== 'PENDING' || row.revision.toString() !== input.expectedRevision) throw new ConflictException(STALE_MESSAGE);
      await transaction.extractedMetadata.update({ where: { id: input.metadataId }, data: { status: 'REJECTED', revision: { increment: 1 } } });
      await this.jobs.cancel(transaction, { userId, kinds: AI_JOBS, documentId });
      if (!await transaction.extractedMetadata.count({ where: { documentId, status: 'CONFIRMED' } })) {
        await transaction.document.update({ where: { id: documentId }, data: { typeCode: OTHER_TYPE, revision: { increment: 1 } } });
      }
      await refreshSearch(transaction, userId, [documentId]);
    }, { maxWait: 10_000, timeout: 30_000 });
    return this.detail(userId, documentId);
  }
}
