import { Prisma } from '@prisma/client';
import { formatClock } from '../obligations/schedule';

export interface ActionItem {
  id: string;
  kind: 'PAYMENT' | 'RENEWAL' | 'CANCELLATION' | 'EXPIRY' | 'WARRANTY' | 'CUSTOM';
  title: string;
  amount: number | null;
  currency: string | null;
  recurrence: string | null;
  anchorDate: string | null;
  untilDate: string | null;
  anchorTime: string | null;
  leadMinutes: number[];
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
  revision: string;
}

export interface EventItem {
  id: string;
  occurrenceKey: string;
  dueDate: string;
  status: 'UPCOMING' | 'DONE' | 'SKIPPED' | 'CANCELLED';
  completedAt: string | null;
  revision: string;
  nextReminderAt: string | null;
  snoozedUntil: string | null;
  hasSentReminder: boolean;
  action: ActionItem;
  obligation: { id: string; title: string; counterparty: string | null; documentId: string; documentTitle: string; docType: string | null };
}

export const ACTION_ITEM_SELECT = {
  id: true, kind: true, title: true, amount: true, currency: true, recurrence: true, anchorDate: true, untilDate: true, anchorTime: true,
  leadMinutes: true, status: true, revision: true,
} as const;

export const EVENT_ITEM_SELECT = {
  id: true, occurrenceKey: true, dueDate: true, status: true, completedAt: true, revision: true,
  reminders: { select: { status: true, scheduledAt: true, snoozedUntil: true } },
  action: {
    select: {
      ...ACTION_ITEM_SELECT,
      obligation: { select: { id: true, title: true, counterparty: true, documentId: true, document: { select: { title: true, typeCode: true } } } },
    },
  },
} as const;

type ActionRow = Prisma.ActionGetPayload<{ select: typeof ACTION_ITEM_SELECT }>;
type EventRow = Prisma.EventGetPayload<{ select: typeof EVENT_ITEM_SELECT }>;

export const isoDay = (value: Date): string => value.toISOString().slice(0, 10);
export const dayValue = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
export const money = (value: Prisma.Decimal | null): number | null => (value === null ? null : Number(value.toString()));

export function actionItem(row: ActionRow): ActionItem {
  return {
    id: row.id, kind: row.kind, title: row.title, amount: money(row.amount), currency: row.currency, recurrence: row.recurrence,
    anchorDate: row.anchorDate ? isoDay(row.anchorDate) : null, untilDate: row.untilDate ? isoDay(row.untilDate) : null,
    anchorTime: formatClock(row.anchorTime), leadMinutes: [...row.leadMinutes], status: row.status, revision: row.revision.toString(),
  };
}

export function eventItem(row: EventRow): EventItem {
  const pending = row.reminders.filter((reminder) => reminder.status === 'PENDING');
  const due = pending.map((reminder) => (reminder.snoozedUntil ?? reminder.scheduledAt).getTime()).sort((a, b) => a - b);
  const snoozed = pending.flatMap((reminder) => (reminder.snoozedUntil ? [reminder.snoozedUntil.getTime()] : [])).sort((a, b) => b - a);
  const { obligation, ...action } = row.action;
  return {
    id: row.id, occurrenceKey: row.occurrenceKey, dueDate: row.dueDate ? isoDay(row.dueDate) : row.occurrenceKey.slice(0, 10), status: row.status,
    completedAt: row.completedAt?.toISOString() ?? null, revision: row.revision.toString(),
    nextReminderAt: due.length ? new Date(due[0]).toISOString() : null,
    snoozedUntil: row.status === 'UPCOMING' && snoozed.length ? new Date(snoozed[0]).toISOString() : null,
    hasSentReminder: row.reminders.some((reminder) => reminder.status === 'SENT'),
    action: actionItem(action),
    obligation: {
      id: obligation.id, title: obligation.title, counterparty: obligation.counterparty, documentId: obligation.documentId,
      documentTitle: obligation.document.title, docType: obligation.document.typeCode,
    },
  };
}

export interface TaskSummary {
  overdue: number;
  dueToday: number;
  dueThisWeek: number;
  totalsByCurrency: { currency: string; amount: number }[];
  hasChannel: boolean;
}

export function summarize(rows: readonly { dueDate: Date | null; amount: Prisma.Decimal | null; currency: string | null }[], today: string, weekEnd: string): Omit<TaskSummary, 'hasChannel'> {
  const totals = new Map<string, Prisma.Decimal>();
  let overdue = 0;
  let dueToday = 0;
  let dueThisWeek = 0;
  for (const row of rows) {
    if (!row.dueDate) continue;
    const due = isoDay(row.dueDate);
    if (due > weekEnd) continue;
    if (due < today) overdue++;
    else dueThisWeek++;
    if (due === today) dueToday++;
    if (row.amount !== null && row.currency) totals.set(row.currency, (totals.get(row.currency) ?? new Prisma.Decimal(0)).plus(row.amount));
  }
  const totalsByCurrency = [...totals].map(([currency, amount]) => ({ currency, amount: Number(amount.toString()) }))
    .sort((a, b) => (a.currency === 'VND' ? -1 : b.currency === 'VND' ? 1 : a.currency.localeCompare(b.currency)));
  return { overdue, dueToday, dueThisWeek, totalsByCurrency };
}
