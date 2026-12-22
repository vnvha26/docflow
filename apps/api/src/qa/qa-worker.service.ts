import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AiGateway } from '../ai/ai-gateway';
import { API_CONFIG, ApiConfig } from '../config';
import { PrismaService } from '../database/prisma.service';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { safeTimezone } from '../obligations/schedule';
import { QaRetrievalService, QaScope } from './qa-retrieval.service';
import {
  ANSWER_INSTRUCTIONS, ANSWER_OUTPUT_TOKENS, AnswerOutput, HistoryTurn, NO_SOURCES_ANSWER, QA_PROMPT_VERSION, QaSource, REWRITE_INSTRUCTIONS,
  REWRITE_OUTPUT_TOKENS, REWRITE_SCHEMA, RewriteOutput, answerInput, answerSchema, cleanSubQueries, collapse, fallbackQuery, isMultiPartQuestion, rewriteInput,
} from './qa-text';
import { DraftWriter } from './qa-draft';
import { VerifiedAnswer, verifyAnswer } from './qa-verify';

export const ANSWER_PRIORITY = 10;
export const ANSWER_ATTEMPTS = 2;
const ANSWER_LEASE_SECONDS = 240;

export async function queueAnswer(db: Prisma.TransactionClient, jobs: JobQueue, userId: string, questionId: string): Promise<void> {
  await jobs.enqueue(db, {
    userId, kind: 'ANSWER', idempotencyKey: `answer:${questionId}:${randomUUID()}`,
    priority: ANSWER_PRIORITY, maxAttempts: ANSWER_ATTEMPTS, payload: { questionId },
  });
}

export function questionIdOf(payload: Prisma.JsonValue): string | null {
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.questionId : null;
  return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}

export function todayInZone(timezone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: safeTimezone(timezone), day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(now);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('day')}/${pick('month')}/${pick('year')}`;
}

interface Outcome {
  verified: VerifiedAnswer;
  rewrittenQuery: string | null;
  mode: 'hybrid' | 'keyword';
  model: string | null;
  promptTokens: number | null;
  outputTokens: number | null;
}

@Injectable()
export class QaWorkerService {
  private readonly logger = new Logger(QaWorkerService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(QaRetrievalService) private readonly retrieval: QaRetrievalService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    const questionId = questionIdOf(job.payload);
    if (!questionId) throw new Error('INVALID_JOB');
    const started = Date.now();
    const question = await this.prisma.question.findFirst({
      where: { id: questionId, userId: job.userId, status: 'PENDING' },
      select: {
        id: true, conversationId: true, turnNumber: true, question: true, pinnedDocumentIds: true,
        conversation: { select: { scope: true, documentId: true, docType: true, folderId: true } },
      },
    });
    if (!question) return;
    const scope: QaScope = question.conversation;
    if (scope.scope === 'DOCUMENT' && await this.documentNotReady(job.userId, scope.documentId!)) {
      await this.finish(job, questionId, { status: 'FAILED', errorCode: 'DOCUMENT_NOT_READY' });
      return;
    }
    if (!await this.jobs.extend(job, ANSWER_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const history = await this.history(job.userId, question.conversationId, question.turnNumber);
    const plan = question.turnNumber > 1 || isMultiPartQuestion(question.question) ? await this.plan(history, question.question) : null;
    const rewrittenQuery = question.turnNumber > 1 ? plan?.query ?? null : null;
    const standalone = question.turnNumber > 1 && plan?.rewritten ? plan.query : null;
    const retrieval = await this.retrieval.retrieve(job.userId, scope, rewrittenQuery ?? question.question, plan?.subQueries ?? [], question.pinnedDocumentIds);
    const outcome: Outcome = {
      verified: { status: 'NOT_FOUND', answer: NO_SOURCES_ANSWER, citations: [], citedDocumentIds: [] },
      rewrittenQuery, mode: retrieval.mode, model: null, promptTokens: null, outputTokens: null,
    };
    let output: AnswerOutput | null = null;
    if (retrieval.sources.length) {
      if (!await this.jobs.extend(job, ANSWER_LEASE_SECONDS)) throw new Error('LEASE_LOST');
      const user = this.prisma.user?.findUnique
        ? await this.prisma.user.findUnique({ where: { id: job.userId }, select: { timezone: true } }) : null;
      const today = todayInZone(user?.timezone ?? '');
      const drafts = this.config.qa.streamDraft ? new DraftWriter(this.prisma, job.userId, questionId) : null;
      let result: Awaited<ReturnType<AiGateway['complete']>>;
      try {
        result = await this.ai.complete<AnswerOutput>({
          name: 'answer', instructions: ANSWER_INSTRUCTIONS, document: standalone ? answerInput([], standalone, retrieval.sources, today) : answerInput(history, question.question, retrieval.sources, today),
          schema: answerSchema(retrieval.sources.map((source) => source.id)), maxOutputTokens: ANSWER_OUTPUT_TOKENS,
        }, undefined, drafts ? (content) => drafts.push(content) : undefined);
      } catch (failure) {
        await drafts?.close();
        if (drafts) await this.clearDraft(job.userId, questionId);
        throw failure;
      } finally {
        await drafts?.close();
      }
      output = result.value as AnswerOutput;
      Object.assign(outcome, { model: result.model, promptTokens: result.promptTokens, outputTokens: result.outputTokens });
    }
    await this.prisma.$transaction(async (transaction) => {
      if (!await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const sources = output ? await this.liveSources(transaction, job.userId, retrieval.sources) : [];
      if (output) outcome.verified = verifyAnswer(output, sources);
      const verified = outcome.verified;
      const saved = await transaction.question.updateMany({
        where: { id: questionId, userId: job.userId, status: 'PENDING' },
        data: {
          status: verified.status, answer: verified.answer, citations: verified.citations as unknown as Prisma.InputJsonArray,
          citedDocumentIds: verified.citedDocumentIds, rewrittenQuery: outcome.rewrittenQuery, retrievalMode: outcome.mode, draftAnswer: null,
          model: outcome.model?.slice(0, 128) ?? null, promptVersion: QA_PROMPT_VERSION, errorCode: null,
          latencyMs: Date.now() - started, promptTokens: outcome.promptTokens, outputTokens: outcome.outputTokens, answeredAt: new Date(),
        },
      });
      if (saved.count) await transaction.conversation.updateMany({ where: { id: question.conversationId, userId: job.userId }, data: { updatedAt: new Date() } });
      this.logger.log(`Hỏi đáp user ${job.userId.slice(0, 8)} lượt ${question.turnNumber} (${questionId}): ${verified.status}, ${verified.citations.length}/${retrieval.sources.length} nguồn, ${outcome.mode}${retrieval.reranked ? ' + rerank' : ''}, ${Date.now() - started} ms.`);
    });
  }

  private async clearDraft(userId: string, questionId: string): Promise<void> {
    await this.prisma.question.updateMany({ where: { id: questionId, userId, status: 'PENDING' }, data: { draftAnswer: null } })
      .catch(() => this.logger.warn(`Không xóa được bản nháp câu trả lời (${questionId}).`));
  }

  async markFailed(job: ClaimedJob, code: string): Promise<void> {
    const questionId = questionIdOf(job.payload);
    if (questionId) await this.finish(job, questionId, { status: 'FAILED', errorCode: code.slice(0, 64) }, false);
  }

  private async finish(job: ClaimedJob, questionId: string, result: { status: 'FAILED'; errorCode: string }, fenced = true): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      if (fenced && !await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const saved = await transaction.question.updateMany({
        where: { id: questionId, userId: job.userId, status: 'PENDING' },
        data: { status: result.status, errorCode: result.errorCode, answer: null, draftAnswer: null, promptVersion: QA_PROMPT_VERSION },
      });
      if (saved.count) {
        await transaction.$executeRaw`
          UPDATE "Conversation" SET "updatedAt" = now()
          WHERE "userId" = ${job.userId}::uuid AND "id" = (SELECT "conversationId" FROM "Question" WHERE "id" = ${questionId}::uuid)`;
      }
    });
  }

  private async documentNotReady(userId: string, documentId: string): Promise<boolean> {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, userId, deletedAt: null },
      select: { versions: { orderBy: { number: 'desc' }, take: 1, select: { parseState: true, summaries: { where: { status: 'READY' }, take: 1, select: { id: true } } } } },
    });
    const latest = document?.versions[0];
    return !!latest && (latest.parseState === 'PENDING' || latest.parseState === 'PROCESSING') && !latest.summaries.length;
  }

  private async history(userId: string, conversationId: string, turnNumber: number): Promise<HistoryTurn[]> {
    if (turnNumber <= 1 || this.config.qa.historyTurns === 0) return [];
    const rows = await this.prisma.question.findMany({
      where: { userId, conversationId, turnNumber: { lt: turnNumber }, status: { in: ['ANSWERED', 'NOT_FOUND'] } },
      orderBy: { turnNumber: 'desc' }, take: this.config.qa.historyTurns, select: { question: true, answer: true },
    });
    return rows.reverse().map((row) => ({ question: row.question, answer: row.answer ?? '' }));
  }

  private async plan(history: HistoryTurn[], question: string): Promise<{ query: string; subQueries: string[]; rewritten: boolean }> {
    try {
      const result = await this.ai.complete<RewriteOutput>({
        name: 'rewrite_query', instructions: REWRITE_INSTRUCTIONS, document: rewriteInput(history, question),
        schema: REWRITE_SCHEMA, maxOutputTokens: REWRITE_OUTPUT_TOKENS,
      });
      const value = collapse(result.value.standaloneQuery);
      const query = value.length >= 2 ? value.slice(0, 600) : history.length ? fallbackQuery(history, question) : collapse(question);
      return { query, subQueries: cleanSubQueries(result.value.subQueries, query), rewritten: value.length >= 2 };
    } catch {
      this.logger.warn('Không phân tích được câu hỏi; dùng câu hỏi gốc.');
      return { query: history.length ? fallbackQuery(history, question) : collapse(question), subQueries: [], rewritten: false };
    }
  }

  private async liveSources(db: Prisma.TransactionClient, userId: string, sources: QaSource[]): Promise<QaSource[]> {
    const ids = [...new Set(sources.map((source) => source.documentId))];
    const live = await db.document.findMany({
      where: { userId, id: { in: ids }, deletedAt: null, purgedAt: null }, select: { id: true },
    });
    const alive = new Set(live.map((row) => row.id));
    return sources.filter((source) => alive.has(source.documentId));
  }
}
