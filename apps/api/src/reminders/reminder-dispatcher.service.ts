import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotificationStatus, Prisma } from '@prisma/client';
import { API_CONFIG, ApiConfig } from '../config';
import { PrismaService } from '../database/prisma.service';
import { reminderMessage } from '../integrations/telegram-message';
import { SendOutcome, TelegramClient } from '../integrations/telegram.client';
import { safeTimezone, todayIn } from '../obligations/schedule';
import { isoDay } from './reminders-view';

export const REMINDER_LEASE_SECONDS = 120;
export const MAX_REMINDER_ATTEMPTS = 5;
const BATCH = 10;
const CLEANUP_EVERY_MS = 60_000;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

export interface ClaimedReminder {
  id: string;
  userId: string;
  eventId: string;
  integrationId: string;
  leadMinutes: number;
  deliveryGeneration: number;
  attempts: number;
}

export type Preparation =
  | { kind: 'send'; key: string; chatId: string; text: string }
  | { kind: 'already-sent'; sentAt: Date }
  | { kind: 'unknown' }
  | { kind: 'release' };

export interface DispatchResult { claimed: number; sent: number; failed: number; retried: number; unknown: number; cancelled: number }

export function idempotencyKey(reminderId: string, generation: number): string {
  return `rem:${reminderId}:g${generation}`;
}

export function previousDecision(status: NotificationStatus | null): 'send' | 'already-sent' | 'unknown' {
  if (status === 'SENT') return 'already-sent';
  if (status === 'UNKNOWN' || status === 'SENDING') return 'unknown';
  return 'send';
}

export function retryDelayMs(attempts: number, retryAfterSeconds?: number): number {
  const base = BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
  return Math.max(base, (retryAfterSeconds ?? 0) * 1000);
}

@Injectable()
export class ReminderDispatcherService {
  private readonly logger = new Logger(ReminderDispatcherService.name);
  private nextCleanup = 0;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TelegramClient) private readonly telegram: TelegramClient,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  async cancelOrphans(): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE "Reminder" r
      SET "status" = 'CANCELLED', "leaseOwner" = NULL, "leaseUntil" = NULL, "revision" = r."revision" + 1, "updatedAt" = now()
      FROM "Event" e
      JOIN "Action" a ON a."id" = e."actionId" AND a."userId" = e."userId"
      JOIN "Obligation" o ON o."id" = a."obligationId" AND o."userId" = a."userId"
      WHERE r."status" = 'PENDING' AND e."id" = r."eventId" AND e."userId" = r."userId"
        AND (r."leaseUntil" IS NULL OR r."leaseUntil" <= now())
        AND (e."status" <> 'UPCOMING' OR a."status" = 'CANCELLED' OR o."status" <> 'ACTIVE')`;
  }

  async claim(workerId: string, limit = BATCH): Promise<ClaimedReminder[]> {
    return this.prisma.$queryRaw<ClaimedReminder[]>`
      WITH due AS (
        SELECT r."id"
        FROM "Reminder" r
        JOIN "Event" e ON e."id" = r."eventId" AND e."userId" = r."userId"
        JOIN "Action" a ON a."id" = e."actionId" AND a."userId" = e."userId"
        JOIN "Obligation" o ON o."id" = a."obligationId" AND o."userId" = a."userId"
        JOIN "Document" d ON d."id" = o."documentId" AND d."userId" = o."userId"
        JOIN "Integration" i ON i."id" = r."integrationId" AND i."userId" = r."userId"
        WHERE r."status" = 'PENDING'
          AND COALESCE(r."snoozedUntil", r."scheduledAt") <= now()
          AND (r."leaseUntil" IS NULL OR r."leaseUntil" <= now())
          AND e."status" = 'UPCOMING' AND a."status" = 'ACTIVE' AND o."status" = 'ACTIVE'
          AND d."deletedAt" IS NULL AND d."purgedAt" IS NULL
          AND i."kind" = 'TELEGRAM' AND i."enabled" = true AND i."verifiedAt" IS NOT NULL AND i."target" IS NOT NULL
        ORDER BY COALESCE(r."snoozedUntil", r."scheduledAt") ASC, r."id" ASC
        LIMIT ${limit}
        FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE "Reminder" r
      SET "leaseOwner" = ${workerId}, "leaseUntil" = now() + make_interval(secs => ${REMINDER_LEASE_SECONDS}::int),
          "attempts" = r."attempts" + 1, "revision" = r."revision" + 1, "updatedAt" = now()
      FROM due
      WHERE r."id" = due."id"
      RETURNING r."id", r."userId", r."eventId", r."integrationId", r."leadMinutes", r."deliveryGeneration", r."attempts"`;
  }

  async prepare(reminder: ClaimedReminder, workerId: string, now: Date): Promise<Preparation> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.reminder.findFirst({
        where: { id: reminder.id, userId: reminder.userId, status: 'PENDING', leaseOwner: workerId, deliveryGeneration: reminder.deliveryGeneration },
        select: {
          integration: { select: { enabled: true, verifiedAt: true, target: true } },
          user: { select: { timezone: true, notificationDetail: true } },
          event: {
            select: {
              status: true, dueDate: true,
              action: {
                select: {
                  kind: true, title: true, amount: true, currency: true, status: true,
                  obligation: { select: { status: true, counterparty: true, document: { select: { deletedAt: true, purgedAt: true } } } },
                },
              },
            },
          },
        },
      });
      if (!row) return { kind: 'release' } as const;
      const { event, integration, user } = row;
      const action = event.action;
      const live = event.status === 'UPCOMING' && event.dueDate && action.status === 'ACTIVE' && action.obligation.status === 'ACTIVE'
        && !action.obligation.document.deletedAt && !action.obligation.document.purgedAt
        && integration.enabled && integration.verifiedAt && integration.target;
      if (!live) return { kind: 'release' } as const;
      const existing = await tx.notification.findUnique({
        where: { reminderId_deliveryGeneration: { reminderId: reminder.id, deliveryGeneration: reminder.deliveryGeneration } },
        select: { id: true, status: true, sentAt: true, idempotencyKey: true },
      });
      const decision = previousDecision(existing?.status ?? null);
      if (decision === 'already-sent') return { kind: 'already-sent', sentAt: existing!.sentAt ?? now } as const;
      if (decision === 'unknown') return { kind: 'unknown' } as const;
      const key = existing?.idempotencyKey ?? idempotencyKey(reminder.id, reminder.deliveryGeneration);
      if (existing) {
        await tx.notification.update({ where: { id: existing.id }, data: { status: 'SENDING', attempts: { increment: 1 }, lastAttemptAt: now } });
      } else {
        await tx.notification.create({
          data: { userId: reminder.userId, reminderId: reminder.id, deliveryGeneration: reminder.deliveryGeneration, idempotencyKey: key, status: 'SENDING', attempts: 1, lastAttemptAt: now },
        });
      }
      const timezone = safeTimezone(user.timezone);
      const text = reminderMessage({
        kind: action.kind, title: action.title, dueDate: isoDay(event.dueDate!), today: todayIn(timezone, now),
        amount: action.amount === null ? null : Number(action.amount.toString()), currency: action.currency,
        counterparty: action.obligation.counterparty, detail: user.notificationDetail, webOrigin: this.config.webOrigin,
      });
      return { kind: 'send', key, chatId: integration.target!, text } as const;
    });
  }

  private async finishReminder(tx: Prisma.TransactionClient, reminder: ClaimedReminder, workerId: string, data: Prisma.ReminderUpdateManyMutationInput): Promise<boolean> {
    const updated = await tx.reminder.updateMany({
      where: { id: reminder.id, userId: reminder.userId, status: 'PENDING', leaseOwner: workerId, deliveryGeneration: reminder.deliveryGeneration },
      data: { ...data, leaseOwner: null, leaseUntil: null, revision: { increment: 1 } },
    });
    return updated.count === 1;
  }

  async record(reminder: ClaimedReminder, workerId: string, key: string, outcome: SendOutcome, now: Date): Promise<keyof Omit<DispatchResult, 'claimed' | 'cancelled'> | 'released'> {
    return this.prisma.$transaction(async (tx) => {
      if (outcome.status === 'SENT') {
        await tx.notification.updateMany({
          where: { idempotencyKey: key, status: { in: ['SENDING', 'UNKNOWN'] } },
          data: { status: 'SENT', sentAt: now, providerMessageId: outcome.providerMessageId || null, lastErrorCode: null },
        });
        await this.finishReminder(tx, reminder, workerId, { status: 'SENT', sentAt: now });
        return 'sent';
      }
      if (outcome.status === 'UNKNOWN') {
        await tx.notification.updateMany({
          where: { idempotencyKey: key, status: 'SENDING' },
          data: { status: 'UNKNOWN', lastErrorCode: outcome.code },
        });
        const fenced = await this.finishReminder(tx, reminder, workerId, { status: 'FAILED' });
        return fenced ? 'unknown' : 'released';
      }
      const next = outcome.status === 'RETRYABLE' && reminder.attempts < MAX_REMINDER_ATTEMPTS
        ? { snoozedUntil: new Date(now.getTime() + retryDelayMs(reminder.attempts, outcome.retryAfterSeconds)) }
        : { status: 'FAILED' as const };
      const fenced = await this.finishReminder(tx, reminder, workerId, next);
      if (!fenced) return 'released';
      await tx.notification.updateMany({
        where: { idempotencyKey: key, status: 'SENDING' },
        data: { status: 'FAILED', lastErrorCode: outcome.code },
      });
      return 'status' in next ? 'failed' : 'retried';
    });
  }

  async dispatchOne(reminder: ClaimedReminder, workerId: string, now = new Date()): Promise<keyof Omit<DispatchResult, 'claimed' | 'cancelled'> | 'released'> {
    const prepared = await this.prepare(reminder, workerId, now);
    if (prepared.kind === 'release') {
      await this.prisma.reminder.updateMany({
        where: { id: reminder.id, userId: reminder.userId, leaseOwner: workerId },
        data: { leaseOwner: null, leaseUntil: null, attempts: { decrement: 1 }, revision: { increment: 1 } },
      });
      return 'released';
    }
    if (prepared.kind === 'already-sent') {
      await this.prisma.$transaction((tx) => this.finishReminder(tx, reminder, workerId, { status: 'SENT', sentAt: prepared.sentAt }));
      return 'sent';
    }
    if (prepared.kind === 'unknown') {
      await this.prisma.$transaction(async (tx) => {
        await tx.notification.updateMany({
          where: { reminderId: reminder.id, deliveryGeneration: reminder.deliveryGeneration, status: 'SENDING' },
          data: { status: 'UNKNOWN', lastErrorCode: 'DELIVERY_INTERRUPTED' },
        });
        await this.finishReminder(tx, reminder, workerId, { status: 'FAILED' });
      });
      return 'unknown';
    }
    const outcome = await this.telegram.sendMessage(prepared.chatId, prepared.text);
    const result = await this.record(reminder, workerId, prepared.key, outcome, new Date());
    if (result !== 'sent' && result !== 'released') {
      this.logger.warn(`Nhắc ${reminder.id} (user ${reminder.userId.slice(0, 8)}, g${reminder.deliveryGeneration}): ${result} ${outcome.status === 'SENT' ? '' : outcome.code}`.trim());
    }
    return result;
  }

  async tick(workerId: string, now = new Date()): Promise<DispatchResult> {
    const result: DispatchResult = { claimed: 0, sent: 0, failed: 0, retried: 0, unknown: 0, cancelled: 0 };
    if (!this.telegram.enabled) return result;
    if (now.getTime() >= this.nextCleanup) {
      this.nextCleanup = now.getTime() + CLEANUP_EVERY_MS;
      result.cancelled = await this.cancelOrphans();
    }
    const claimed = await this.claim(workerId);
    result.claimed = claimed.length;
    for (const reminder of claimed) {
      try {
        const outcome = await this.dispatchOne(reminder, workerId);
        if (outcome !== 'released') result[outcome]++;
      } catch {
        this.logger.error(`Không xử lý được nhắc ${reminder.id}; sẽ thử lại khi hết lease.`);
      }
    }
    return result;
  }
}
