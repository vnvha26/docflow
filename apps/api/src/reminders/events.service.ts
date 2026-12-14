import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fieldError } from '../common/field-error';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { parseDate } from '../extraction/field-schema';
import { ACTION_SCHEDULE_SELECT, activeIntegrations, syncEventReminders } from '../obligations/obligation-sync';
import { HORIZON_DAYS, REMINDER_HOUR, addDays, safeTimezone, todayIn, zonedTime } from '../obligations/schedule';
import { EventListStatus, EventsQuery, RevisionDto, SnoozeDto } from './reminders.dto';
import { EVENT_ITEM_SELECT, EventItem, TaskSummary, dayValue, eventItem, summarize } from './reminders-view';

type Tx = Prisma.TransactionClient;

export const STALE_EVENT = 'Việc này vừa được cập nhật ở nơi khác. Vui lòng tải lại.';
export const NO_CHANNEL = 'Bạn chưa bật kênh nhắc Telegram để hoãn lời nhắc — hãy liên kết Telegram trong Cài đặt tài khoản.';
export const PAUSED_EVENT = 'Lịch nhắc đang tạm dừng — hãy bật lại trước khi hoãn.';
const NOT_FOUND = 'Không tìm thấy việc cần làm.';
const WEEK_DAYS = 7;
const SNOOZE_MIN_MS = 60_000;
const SNOOZE_MAX_MS = HORIZON_DAYS * 24 * 3_600_000;
const DEFAULT_LIMIT = 50;

export interface EventsPage { items: EventItem[]; nextCursor: string | null; summary: TaskSummary }
export interface EventCount { overdue: number; dueThisWeek: number }

interface Cursor { d: string; i: string }

const LIVE_DOCUMENT = { deletedAt: null, purgedAt: null } as const;

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (typeof parsed.d === 'string' && parseDate(parsed.d) && typeof parsed.i === 'string' && /^[0-9a-f-]{36}$/i.test(parsed.i)) {
      return { d: parsed.d, i: parsed.i };
    }
  } catch {
    return null;
  }
  return null;
}

@Injectable()
export class EventsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private async timezoneOf(client: Tx | PrismaService, userId: string): Promise<string> {
    const user = await client.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    if (!user) throw new NotFoundException('Không tìm thấy tài khoản.');
    return safeTimezone(user.timezone);
  }

  async list(userId: string, query: EventsQuery, now = new Date()): Promise<EventsPage> {
    const statuses: EventListStatus[] = query.status?.length ? [...new Set(query.status)] : ['UPCOMING'];
    if (query.from && !parseDate(query.from)) throw fieldError('from', 'Ngày bắt đầu không hợp lệ.');
    if (query.to && !parseDate(query.to)) throw fieldError('to', 'Ngày kết thúc không hợp lệ.');
    if (query.from && query.to && query.from > query.to) throw fieldError('to', 'Ngày kết thúc phải sau ngày bắt đầu.');
    const cursor = decodeCursor(query.cursor);
    if (query.cursor && !cursor) throw fieldError('cursor', 'Con trỏ phân trang không hợp lệ.');
    const limit = query.limit ?? DEFAULT_LIMIT;
    const descending = !statuses.includes('UPCOMING');
    const includeOverdue = query.includeOverdue ?? (statuses.includes('UPCOMING') && query.from !== undefined);
    const range: Prisma.DateTimeNullableFilter = { not: null };
    if (query.from) range.gte = dayValue(query.from);
    if (query.to) range.lte = dayValue(query.to);
    const scope: Prisma.EventWhereInput = {
      userId,
      action: {
        status: { in: ['ACTIVE', 'PAUSED'] },
        ...(query.kind?.length ? { kind: { in: query.kind } } : {}),
        obligation: { status: 'ACTIVE', ...(query.documentId ? { documentId: query.documentId } : {}), document: LIVE_DOCUMENT },
      },
    };
    const windows: Prisma.EventWhereInput[] = [{ status: { in: statuses }, dueDate: range }];
    if (includeOverdue && statuses.includes('UPCOMING') && query.from) windows.push({ status: 'UPCOMING', dueDate: { not: null, lt: dayValue(query.from) } });
    const and: Prisma.EventWhereInput[] = [scope, { OR: windows }];
    if (cursor) {
      const at = dayValue(cursor.d);
      and.push({ OR: descending
        ? [{ dueDate: { lt: at } }, { dueDate: at, id: { lt: cursor.i } }]
        : [{ dueDate: { gt: at } }, { dueDate: at, id: { gt: cursor.i } }] });
    }
    const direction = descending ? 'desc' : 'asc';
    const rows = await this.prisma.event.findMany({
      where: { AND: and }, orderBy: [{ dueDate: direction }, { id: direction }], take: limit + 1, select: EVENT_ITEM_SELECT,
    });
    const page = rows.slice(0, limit).map(eventItem);
    const last = page[page.length - 1];
    const nextCursor = rows.length > limit && last ? encodeCursor({ d: last.dueDate, i: last.id }) : null;
    return { items: page, nextCursor, summary: await this.summary(userId, now) };
  }

  async summary(userId: string, now = new Date()): Promise<TaskSummary> {
    const timezone = await this.timezoneOf(this.prisma, userId);
    const today = todayIn(timezone, now);
    const weekEnd = addDays(today, WEEK_DAYS);
    const [rows, channels] = await Promise.all([
      this.prisma.event.findMany({
        where: {
          userId, status: 'UPCOMING', dueDate: { not: null, lte: dayValue(weekEnd) },
          action: { status: 'ACTIVE', obligation: { status: 'ACTIVE', document: LIVE_DOCUMENT } },
        },
        select: { dueDate: true, action: { select: { amount: true, currency: true } } },
      }),
      this.prisma.integration.count({ where: { userId, enabled: true, verifiedAt: { not: null } } }),
    ]);
    const flat = rows.map((row) => ({ dueDate: row.dueDate, amount: row.action.amount, currency: row.action.currency }));
    return { ...summarize(flat, today, weekEnd), hasChannel: channels > 0 };
  }

  async count(userId: string, now = new Date()): Promise<EventCount> {
    const summary = await this.summary(userId, now);
    return { overdue: summary.overdue, dueThisWeek: summary.dueThisWeek };
  }

  private async load(tx: Tx, userId: string, id: string) {
    const event = await tx.event.findFirst({
      where: { id, userId, action: { obligation: { document: LIVE_DOCUMENT } } },
      select: {
        id: true, status: true, revision: true, dueDate: true,
        action: { select: { ...ACTION_SCHEDULE_SELECT, status: true, obligation: { select: { status: true } } } },
      },
    });
    if (!event || !event.dueDate) throw new NotFoundException(NOT_FOUND);
    if (event.action.obligation.status !== 'ACTIVE' || (event.action.status !== 'ACTIVE' && event.action.status !== 'PAUSED')) {
      throw new ConflictException('Việc này không còn hiệu lực.');
    }
    return { ...event, dueDate: event.dueDate };
  }

  private async item(tx: Tx, userId: string, id: string): Promise<EventItem> {
    const row = await tx.event.findFirst({ where: { id, userId }, select: EVENT_ITEM_SELECT });
    if (!row) throw new NotFoundException(NOT_FOUND);
    return eventItem(row);
  }

  private async cancelPending(tx: Tx, userId: string, eventId: string): Promise<void> {
    await tx.reminder.updateMany({
      where: { userId, eventId, status: 'PENDING' }, data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } },
    });
  }

  private async mutate(userId: string, id: string, run: (tx: Tx, event: Awaited<ReturnType<EventsService['load']>>) => Promise<void>): Promise<EventItem> {
    return this.prisma.$transaction(async (tx) => {
      await lockUserFiles(tx, userId);
      const event = await this.load(tx, userId, id);
      await run(tx, event);
      return this.item(tx, userId, id);
    });
  }

  complete(userId: string, id: string, input: RevisionDto, now = new Date()): Promise<EventItem> {
    return this.mutate(userId, id, async (tx, event) => {
      if (event.status === 'DONE') return;
      if (event.revision.toString() !== input.expectedRevision || event.status !== 'UPCOMING') throw new ConflictException(STALE_EVENT);
      await tx.event.update({ where: { id }, data: { status: 'DONE', completedAt: now, revision: { increment: 1 } } });
      await this.cancelPending(tx, userId, id);
    });
  }

  skip(userId: string, id: string, input: RevisionDto): Promise<EventItem> {
    return this.mutate(userId, id, async (tx, event) => {
      if (event.status === 'SKIPPED') return;
      if (event.revision.toString() !== input.expectedRevision || event.status !== 'UPCOMING') throw new ConflictException(STALE_EVENT);
      await tx.event.update({ where: { id }, data: { status: 'SKIPPED', revision: { increment: 1 } } });
      await this.cancelPending(tx, userId, id);
    });
  }

  reopen(userId: string, id: string, input: RevisionDto, now = new Date()): Promise<EventItem> {
    return this.mutate(userId, id, async (tx, event) => {
      if (event.status === 'UPCOMING') return;
      if (event.revision.toString() !== input.expectedRevision || (event.status !== 'DONE' && event.status !== 'SKIPPED')) throw new ConflictException(STALE_EVENT);
      await tx.event.update({ where: { id }, data: { status: 'UPCOMING', completedAt: null, revision: { increment: 1 } } });
      if (event.action.status === 'ACTIVE') {
        await syncEventReminders(tx, event.action, id, event.dueDate, await activeIntegrations(tx, userId), now);
      }
    });
  }

  snoozeTarget(input: SnoozeDto, timezone: string, now: Date): Date {
    const hasPreset = input.preset !== undefined && input.preset !== null;
    const hasUntil = input.until !== undefined && input.until !== null;
    if (hasPreset === hasUntil) throw fieldError('preset', 'Chọn một mốc hoãn hoặc nhập thời điểm cụ thể.');
    let target: Date;
    if (hasUntil) {
      target = new Date(input.until!);
    } else if (input.preset === '1h') {
      target = new Date(now.getTime() + 3_600_000);
    } else {
      const today = todayIn(timezone, now);
      target = zonedTime(addDays(today, input.preset === 'tomorrow' ? 1 : 3), REMINDER_HOUR, 0, timezone);
    }
    const field = hasUntil ? 'until' : 'preset';
    if (Number.isNaN(target.getTime()) || target.getTime() <= now.getTime() + SNOOZE_MIN_MS) throw fieldError(field, 'Thời điểm hoãn phải ở tương lai.');
    if (target.getTime() > now.getTime() + SNOOZE_MAX_MS) throw fieldError(field, 'Chỉ hoãn được tối đa 90 ngày.');
    return target;
  }

  async snooze(userId: string, id: string, input: SnoozeDto, now = new Date()): Promise<EventItem> {
    const target = this.snoozeTarget(input, await this.timezoneOf(this.prisma, userId), now);
    return this.mutate(userId, id, async (tx, event) => {
      if (event.action.status === 'PAUSED') throw new ConflictException(PAUSED_EVENT);
      if (event.revision.toString() !== input.expectedRevision || event.status !== 'UPCOMING') throw new ConflictException(STALE_EVENT);
      const reminders = await tx.reminder.findMany({
        where: { userId, eventId: id }, select: { id: true, integrationId: true, leadMinutes: true, status: true, scheduledAt: true, snoozedUntil: true },
      });
      const pending = reminders.filter((reminder) => reminder.status === 'PENDING');
      if (pending.length) {
        const earlier = pending.filter((reminder) => (reminder.snoozedUntil ?? reminder.scheduledAt).getTime() < target.getTime()).map((reminder) => reminder.id);
        let targets = earlier;
        if (!targets.length) {
          const earliest = new Map<string, typeof pending[number]>();
          for (const row of pending) {
            const prev = earliest.get(row.integrationId);
            if (!prev || (row.snoozedUntil ?? row.scheduledAt).getTime() < (prev.snoozedUntil ?? prev.scheduledAt).getTime()) {
              earliest.set(row.integrationId, row);
            }
          }
          targets = [...earliest.values()].map((row) => row.id);
        }
        await tx.reminder.updateMany({
          where: { userId, id: { in: targets }, status: 'PENDING' },
          data: { snoozedUntil: target, leaseOwner: null, leaseUntil: null, revision: { increment: 1 } },
        });
      } else {
        const integrations = await activeIntegrations(tx, userId);
        if (!integrations.length) throw new ConflictException(NO_CHANNEL);
        for (const integrationId of integrations) {
          const own = reminders.filter((reminder) => reminder.integrationId === integrationId).sort((a, b) => a.leadMinutes - b.leadMinutes);
          if (own.length) {
            await tx.reminder.update({
              where: { id: own[0].id },
              data: {
                status: 'PENDING', snoozedUntil: target, sentAt: null, attempts: 0, leaseOwner: null, leaseUntil: null,
                deliveryGeneration: { increment: 1 }, revision: { increment: 1 },
              },
            });
          } else {
            await tx.reminder.create({ data: { userId, eventId: id, integrationId, leadMinutes: 0, scheduledAt: target, snoozedUntil: target } });
          }
        }
      }
      await tx.event.update({ where: { id }, data: { revision: { increment: 1 } } });
    });
  }
}
