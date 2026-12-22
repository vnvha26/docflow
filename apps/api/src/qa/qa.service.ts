import { ConflictException, HttpException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, QuestionScope, QuestionStatus } from '@prisma/client';
import { fieldError } from '../common/field-error';
import { API_CONFIG, ApiConfig } from '../config';
import { PrismaService } from '../database/prisma.service';
import { JobQueue } from '../jobs/job-queue.service';
import { QuestionCitation } from './qa-verify';
import { conversationTitle } from './qa-text';
import { queueAnswer } from './qa-worker.service';
import { ConversationsQuery, CreateConversationDto, MessageDto } from './qa.dto';

type Tx = Prisma.TransactionClient;

const WINDOW_MINUTES = 60;
const DEFAULT_LIMIT = 30;
const MAX_TURNS = 100;
const INVALID_CURSOR = 'Con trỏ phân trang không hợp lệ.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_GONE = 'Không tìm thấy cuộc trò chuyện.';
const QUESTION_GONE = 'Không tìm thấy câu hỏi.';
const STILL_ANSWERING = 'Câu hỏi trước vẫn đang được trả lời. Vui lòng đợi.';

export class QaRateLimitError extends HttpException {
  constructor(readonly retryAfter: number) {
    super({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Bạn đã hỏi quá nhiều trong một giờ. Vui lòng thử lại sau.', retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export interface TurnView {
  id: string;
  conversationId: string;
  turnNumber: number;
  question: string;
  status: QuestionStatus;
  answer: string | null;
  citations: QuestionCitation[];
  retrievalMode: 'hybrid' | 'keyword' | null;
  errorCode: string | null;
  createdAt: Date;
  answeredAt: Date | null;
  draft: string | null;
  pinnedDocuments: { id: string; title: string }[];
}

export interface ScopeView {
  scope: QuestionScope;
  documentId: string | null;
  docType: string | null;
  folderId: string | null;
  label: string | null;
  unavailable: boolean;
}

export interface ConversationView {
  id: string;
  title: string;
  scope: ScopeView;
  createdAt: Date;
  updatedAt: Date;
  pending: boolean;
}

export interface Quota { used: number; limit: number; windowMinutes: number }

const TURN_SELECT = {
  id: true, conversationId: true, turnNumber: true, question: true, status: true, answer: true, citations: true,
  retrievalMode: true, errorCode: true, createdAt: true, answeredAt: true, draftAnswer: true, pinnedDocumentIds: true,
} satisfies Prisma.QuestionSelect;

const CONVERSATION_SELECT = {
  id: true, title: true, scope: true, documentId: true, docType: true, folderId: true, createdAt: true, updatedAt: true,
  document: { select: { title: true, deletedAt: true, purgedAt: true } },
  folder: { select: { name: true, deletedAt: true, purgedAt: true } },
  questions: { where: { status: 'PENDING' }, take: 1, select: { id: true } },
} satisfies Prisma.ConversationSelect;

type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof CONVERSATION_SELECT }>;
type TurnRow = Prisma.QuestionGetPayload<{ select: typeof TURN_SELECT }>;

function citationsOf(raw: Prisma.JsonValue): QuestionCitation[] {
  return Array.isArray(raw) ? raw.filter((item): item is Prisma.JsonObject => !!item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => item as unknown as QuestionCitation) : [];
}

export function toTurn(row: TurnRow, titles: ReadonlyMap<string, string> = new Map()): TurnView {
  return {
    id: row.id, conversationId: row.conversationId, turnNumber: row.turnNumber, question: row.question, status: row.status,
    answer: row.answer, citations: citationsOf(row.citations),
    retrievalMode: row.retrievalMode === 'hybrid' || row.retrievalMode === 'keyword' ? row.retrievalMode : null,
    errorCode: row.errorCode, createdAt: row.createdAt, answeredAt: row.answeredAt,
    draft: row.status === 'PENDING' ? row.draftAnswer ?? null : null,
    pinnedDocuments: (row.pinnedDocumentIds ?? []).flatMap((id) => (titles.has(id) ? [{ id, title: titles.get(id)! }] : [])),
  };
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(value: string): { at: Date; id: string } {
  const [first, id, extra] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  const at = new Date(first);
  if (extra !== undefined || !UUID.test(id ?? '') || Number.isNaN(at.getTime()) || at.toISOString() !== first) throw fieldError('cursor', INVALID_CURSOR);
  return { at, id };
}

@Injectable()
export class QaService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  private async lock(tx: Tx, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'user-qa:' + userId}, 0))`;
  }

  private used(db: Tx | PrismaService, userId: string): Promise<number> {
    return db.aIJob.count({ where: { userId, kind: 'ANSWER', createdAt: { gte: new Date(Date.now() - WINDOW_MINUTES * 60_000) } } });
  }

  private async assertQuota(tx: Tx, userId: string): Promise<void> {
    const limit = this.config.qa.maxPerHour;
    const since = new Date(Date.now() - WINDOW_MINUTES * 60_000);
    const used = await this.used(tx, userId);
    if (used < limit) return;
    const oldest = await tx.aIJob.findMany({
      where: { userId, kind: 'ANSWER', createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, skip: limit - 1, take: 1, select: { createdAt: true },
    });
    const frees = (oldest[0]?.createdAt.getTime() ?? Date.now()) + WINDOW_MINUTES * 60_000;
    throw new QaRateLimitError(Math.max(1, Math.ceil((frees - Date.now()) / 1000)));
  }

  async quota(userId: string): Promise<Quota> {
    return { used: await this.used(this.prisma, userId), limit: this.config.qa.maxPerHour, windowMinutes: WINDOW_MINUTES };
  }

  private async scopeTarget(tx: Tx, userId: string, body: CreateConversationDto): Promise<{ scope: QuestionScope; documentId: string | null; docType: string | null; folderId: string | null }> {
    const scope = body.scope ?? 'ALL';
    const none = { documentId: null, docType: null, folderId: null };
    if (scope === 'ALL') return { scope, ...none };
    if (scope === 'DOCUMENT') {
      if (!body.documentId) throw fieldError('documentId', 'Chọn tài liệu cần hỏi.');
      const document = await tx.document.findFirst({ where: { id: body.documentId, userId, purgedAt: null }, select: { deletedAt: true } });
      if (!document) throw new NotFoundException('Không tìm thấy tài liệu.');
      if (document.deletedAt) throw new ConflictException('Tài liệu này đang ở Thùng rác.');
      return { scope, ...none, documentId: body.documentId };
    }
    if (scope === 'DOC_TYPE') {
      if (!body.docType) throw fieldError('docType', 'Chọn loại tài liệu.');
      if (!await tx.documentType.count({ where: { code: body.docType, isActive: true } })) throw fieldError('docType', 'Loại tài liệu không hợp lệ.');
      return { scope, ...none, docType: body.docType };
    }
    if (!body.folderId) throw fieldError('folderId', 'Chọn thư mục.');
    const folder = await tx.folder.findFirst({ where: { id: body.folderId, userId, purgedAt: null }, select: { deletedAt: true } });
    if (!folder) throw new NotFoundException('Không tìm thấy thư mục.');
    if (folder.deletedAt) throw new ConflictException('Thư mục này đang ở Thùng rác.');
    return { scope, ...none, folderId: body.folderId };
  }

  private async turns(db: Tx | PrismaService, userId: string, rows: readonly TurnRow[]): Promise<TurnView[]> {
    const ids = [...new Set(rows.flatMap((row) => row.pinnedDocumentIds ?? []))];
    const documents = ids.length
      ? await db.document.findMany({ where: { userId, id: { in: ids }, deletedAt: null, purgedAt: null }, select: { id: true, title: true } })
      : [];
    const titles = new Map(documents.map((document) => [document.id, document.title]));
    return rows.map((row) => toTurn(row, titles));
  }

  private async pins(tx: Tx, userId: string, scope: QuestionScope, ids: readonly string[] | undefined): Promise<string[]> {
    const wanted = [...new Set(ids ?? [])];
    if (!wanted.length) return [];
    if (scope === 'DOCUMENT') throw fieldError('documentIds', 'Cuộc trò chuyện về một tài liệu không ghim thêm tài liệu khác được.');
    const documents = await tx.document.findMany({ where: { userId, id: { in: wanted }, purgedAt: null }, select: { id: true, deletedAt: true } });
    if (documents.length !== wanted.length) throw new NotFoundException('Không tìm thấy tài liệu được ghim.');
    if (documents.some((document) => document.deletedAt)) throw new ConflictException('Tài liệu được ghim đang ở Thùng rác.');
    return wanted;
  }

  private async scopeLabels(rows: ConversationRow[]): Promise<Map<string, string>> {
    const codes = [...new Set(rows.flatMap((row) => (row.docType ? [row.docType] : [])))];
    if (!codes.length) return new Map();
    const types = await this.prisma.documentType.findMany({ where: { code: { in: codes } }, select: { code: true, name: true } });
    return new Map(types.map((type) => [type.code, type.name]));
  }

  private view(row: ConversationRow, types: Map<string, string>): ConversationView {
    let label: string | null = null;
    let unavailable = false;
    if (row.scope === 'DOCUMENT') {
      label = row.document?.title ?? null;
      unavailable = !row.document || !!row.document.deletedAt || !!row.document.purgedAt;
    } else if (row.scope === 'FOLDER') {
      label = row.folder?.name ?? null;
      unavailable = !row.folder || !!row.folder.deletedAt || !!row.folder.purgedAt;
    } else if (row.scope === 'DOC_TYPE') {
      label = types.get(row.docType!) ?? row.docType;
    }
    return {
      id: row.id, title: row.title, createdAt: row.createdAt, updatedAt: row.updatedAt, pending: row.questions.length > 0,
      scope: { scope: row.scope, documentId: row.documentId, docType: row.docType, folderId: row.folderId, label, unavailable },
    };
  }

  private async conversation(userId: string, id: string): Promise<ConversationView> {
    const row = await this.prisma.conversation.findFirst({ where: { id, userId }, select: CONVERSATION_SELECT });
    if (!row) throw new NotFoundException(CONVERSATION_GONE);
    return this.view(row, await this.scopeLabels([row]));
  }

  async create(userId: string, body: CreateConversationDto): Promise<{ conversation: ConversationView; turn: TurnView }> {
    const { conversationId, turn } = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const target = await this.scopeTarget(tx, userId, body);
      const pinnedDocumentIds = await this.pins(tx, userId, target.scope, body.documentIds);
      await this.assertQuota(tx, userId);
      const conversation = await tx.conversation.create({ data: { userId, title: conversationTitle(body.question), ...target }, select: { id: true } });
      const question = await tx.question.create({
        data: { userId, conversationId: conversation.id, turnNumber: 1, question: body.question, pinnedDocumentIds }, select: TURN_SELECT,
      });
      await queueAnswer(tx, this.jobs, userId, question.id);
      return { conversationId: conversation.id, turn: (await this.turns(tx, userId, [question]))[0] };
    });
    return { conversation: await this.conversation(userId, conversationId), turn };
  }

  async list(userId: string, query: ConversationsQuery): Promise<{ items: ConversationView[]; nextCursor: string | null; quota: Quota }> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    const rows = await this.prisma.conversation.findMany({
      where: {
        userId, ...(query.documentId ? { documentId: query.documentId } : {}),
        ...(cursor ? { OR: [{ updatedAt: { lt: cursor.at } }, { updatedAt: cursor.at, id: { lt: cursor.id } }] } : {}),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: CONVERSATION_SELECT,
    });
    const page = rows.slice(0, limit);
    const types = await this.scopeLabels(page);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => this.view(row, types)),
      nextCursor: rows.length > limit && last ? encodeCursor(last.updatedAt, last.id) : null,
      quota: await this.quota(userId),
    };
  }

  async detail(userId: string, id: string): Promise<{ conversation: ConversationView; turns: TurnView[]; truncated: boolean }> {
    const conversation = await this.conversation(userId, id);
    const rows = await this.prisma.question.findMany({
      where: { userId, conversationId: id }, orderBy: { turnNumber: 'desc' }, take: MAX_TURNS + 1, select: TURN_SELECT,
    });
    return { conversation, turns: await this.turns(this.prisma, userId, rows.slice(0, MAX_TURNS).reverse()), truncated: rows.length > MAX_TURNS };
  }

  async rename(userId: string, id: string, title: string): Promise<ConversationView> {
    const result = await this.prisma.conversation.updateMany({ where: { id, userId }, data: { title } });
    if (!result.count) throw new NotFoundException(CONVERSATION_GONE);
    return this.conversation(userId, id);
  }

  async remove(userId: string, id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const questions = await tx.question.findMany({ where: { userId, conversationId: id }, select: { id: true } });
      const removed = await tx.conversation.deleteMany({ where: { id, userId } });
      if (!removed.count) throw new NotFoundException(CONVERSATION_GONE);
      await this.cancelJobs(tx, userId, questions.map((question) => question.id));
    });
  }

  private async cancelJobs(tx: Tx, userId: string, questionIds: string[]): Promise<void> {
    if (!questionIds.length) return;
    await tx.$executeRaw`
      UPDATE "AIJob" SET "status" = 'CANCELLED', "finishedAt" = now(), "leaseOwner" = NULL, "leaseUntil" = NULL,
        "lastErrorCode" = 'CANCELLED', "updatedAt" = now()
      WHERE "userId" = ${userId}::uuid AND "kind" = 'ANSWER' AND "status" IN ('QUEUED', 'FAILED', 'RUNNING')
        AND "payload"->>'questionId' = ANY(${questionIds}::text[])`;
  }

  private async assertScopeLive(tx: Tx, userId: string, conversationId: string): Promise<QuestionScope> {
    const row = await tx.conversation.findFirst({
      where: { id: conversationId, userId },
      select: { scope: true, document: { select: { deletedAt: true, purgedAt: true } }, folder: { select: { deletedAt: true, purgedAt: true } } },
    });
    if (!row) throw new NotFoundException(CONVERSATION_GONE);
    if (row.scope === 'DOCUMENT' && (!row.document || row.document.deletedAt || row.document.purgedAt)) {
      throw new ConflictException('Tài liệu của cuộc trò chuyện này đang ở Thùng rác hoặc đã bị xóa.');
    }
    if (row.scope === 'FOLDER' && (!row.folder || row.folder.deletedAt || row.folder.purgedAt)) {
      throw new ConflictException('Thư mục của cuộc trò chuyện này đang ở Thùng rác hoặc đã bị xóa.');
    }
    return row.scope;
  }

  async send(userId: string, conversationId: string, body: MessageDto): Promise<{ turn: TurnView }> {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const scope = await this.assertScopeLive(tx, userId, conversationId);
      if (await tx.question.count({ where: { userId, conversationId, status: 'PENDING' } })) throw new ConflictException(STILL_ANSWERING);
      const pinnedDocumentIds = await this.pins(tx, userId, scope, body.documentIds);
      await this.assertQuota(tx, userId);
      const last = await tx.question.aggregate({ where: { conversationId, userId }, _max: { turnNumber: true } });
      const question = await tx.question.create({
        data: { userId, conversationId, turnNumber: (last._max.turnNumber ?? 0) + 1, question: body.question, pinnedDocumentIds }, select: TURN_SELECT,
      });
      await tx.conversation.updateMany({ where: { id: conversationId, userId }, data: { updatedAt: new Date() } });
      await queueAnswer(tx, this.jobs, userId, question.id);
      return { turn: (await this.turns(tx, userId, [question]))[0] };
    });
  }

  async turn(userId: string, questionId: string): Promise<{ turn: TurnView }> {
    const row = await this.prisma.question.findFirst({ where: { id: questionId, userId }, select: TURN_SELECT });
    if (!row) throw new NotFoundException(QUESTION_GONE);
    return { turn: (await this.turns(this.prisma, userId, [row]))[0] };
  }

  async retry(userId: string, questionId: string): Promise<{ turn: TurnView }> {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const row = await tx.question.findFirst({ where: { id: questionId, userId }, select: { status: true, conversationId: true } });
      if (!row) throw new NotFoundException(QUESTION_GONE);
      if (row.status !== 'FAILED') throw new ConflictException('Chỉ thử lại được câu hỏi bị lỗi.');
      await this.assertScopeLive(tx, userId, row.conversationId);
      if (await tx.question.count({ where: { userId, conversationId: row.conversationId, status: 'PENDING' } })) throw new ConflictException(STILL_ANSWERING);
      await this.assertQuota(tx, userId);
      const question = await tx.question.update({
        where: { id: questionId },
        data: {
          status: 'PENDING', answer: null, errorCode: null, answeredAt: null, citations: [], citedDocumentIds: [],
          rewrittenQuery: null, retrievalMode: null, model: null, latencyMs: null, promptTokens: null, outputTokens: null, draftAnswer: null,
        },
        select: TURN_SELECT,
      });
      await tx.conversation.updateMany({ where: { id: row.conversationId, userId }, data: { updatedAt: new Date() } });
      await queueAnswer(tx, this.jobs, userId, questionId);
      return { turn: (await this.turns(tx, userId, [question]))[0] };
    });
  }
}
