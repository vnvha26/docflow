import { Prisma } from '@prisma/client';
import { ActionDraft, ObligationDraft } from './obligation-rules';
import { Clock, DEFAULT_CLOCK, HORIZON_DAYS, Schedule, addDays, clockOf, isOccurrence, occurrences, reminderAt, safeTimezone, todayIn } from './schedule';

type Tx = Prisma.TransactionClient;

export interface SyncInput {
  userId: string;
  documentId: string;
  versionId: string;
  metadataId: string;
  timezone: string;
  drafts: readonly ObligationDraft[];
  now: Date;
}

export interface SyncResult { obligations: number; actions: number; events: number; reminders: number; cancelled: number }

interface Context {
  userId: string; timezone: string; now: Date; today: string; horizon: string; integrations: string[]; onlyIntegration: string | null; result: SyncResult;
}

interface Plan { recurrence: string | null; anchorDate: string; untilDate: string | null; leadMinutes: readonly number[]; clock: Clock }

export interface ActionSchedule {
  id: string; userId: string; recurrence: string | null; anchorDate: Date | null; untilDate: Date | null; anchorTime: Date | null; timezone: string; leadMinutes: number[];
}

export const ACTION_SCHEDULE_SELECT = {
  id: true, userId: true, recurrence: true, anchorDate: true, untilDate: true, anchorTime: true, timezone: true, leadMinutes: true,
} as const;

const emptyResult = (): SyncResult => ({ obligations: 0, actions: 0, events: 0, reminders: 0, cancelled: 0 });

function contextFor(userId: string, timezone: string, now: Date, integrations: string[], onlyIntegration: string | null = null): Context {
  const today = todayIn(timezone, now);
  return { userId, timezone, now, today, horizon: addDays(today, HORIZON_DAYS), integrations, onlyIntegration, result: emptyResult() };
}

export async function activeIntegrations(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx.integration.findMany({ where: { userId, enabled: true, verifiedAt: { not: null } }, select: { id: true } });
  return rows.map((row) => row.id);
}

const day = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const iso = (value: Date): string => value.toISOString().slice(0, 10);

export async function cancelActions(tx: Tx, userId: string, actionIds: string[]): Promise<void> {
  if (!actionIds.length) return;
  await tx.action.updateMany({ where: { userId, id: { in: actionIds }, status: { in: ['ACTIVE', 'PAUSED'] } }, data: { status: 'CANCELLED', revision: { increment: 1 } } });
  await tx.reminder.updateMany({
    where: { userId, status: 'PENDING', event: { actionId: { in: actionIds }, status: 'UPCOMING' } },
    data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } },
  });
  await tx.event.updateMany({ where: { userId, actionId: { in: actionIds }, status: 'UPCOMING' }, data: { status: 'CANCELLED', revision: { increment: 1 } } });
}

export async function cancelObligations(tx: Tx, userId: string, where: { documentIds?: string[]; obligationIds?: string[] }): Promise<number> {
  const filter: Prisma.ObligationWhereInput = {
    userId, status: { in: ['ACTIVE', 'NEEDS_REVIEW'] },
    ...(where.documentIds ? { documentId: { in: where.documentIds } } : {}),
    ...(where.obligationIds ? { id: { in: where.obligationIds } } : {}),
  };
  const rows = await tx.obligation.findMany({ where: filter, select: { id: true, actions: { select: { id: true } } } });
  if (!rows.length) return 0;
  await tx.obligation.updateMany({ where: { userId, id: { in: rows.map((row) => row.id) } }, data: { status: 'CANCELLED', revision: { increment: 1 } } });
  await cancelActions(tx, userId, rows.flatMap((row) => row.actions.map((action) => action.id)));
  return rows.length;
}

async function syncReminders(tx: Tx, context: Context, eventId: string, due: string, leads: readonly number[], clock: Clock): Promise<void> {
  const existing = await tx.reminder.findMany({ where: { userId: context.userId, eventId }, select: { id: true, integrationId: true, leadMinutes: true, status: true, scheduledAt: true } });
  const wanted = new Set<string>();
  for (const integrationId of context.integrations) {
    for (const lead of leads) {
      const scheduledAt = reminderAt(due, lead, context.timezone, clock[0], clock[1]);
      if (scheduledAt <= context.now) continue;
      wanted.add(`${integrationId}:${lead}`);
      const found = existing.find((row) => row.integrationId === integrationId && row.leadMinutes === lead);
      if (!found) {
        await tx.reminder.create({ data: { userId: context.userId, eventId, integrationId, leadMinutes: lead, scheduledAt } });
        context.result.reminders++;
      } else if (found.status === 'PENDING' && found.scheduledAt.getTime() !== scheduledAt.getTime()) {
        await tx.reminder.update({ where: { id: found.id }, data: { scheduledAt, snoozedUntil: null, revision: { increment: 1 } } });
        context.result.reminders++;
      } else if (found.status === 'CANCELLED') {
        await tx.reminder.update({
          where: { id: found.id },
          data: {
            status: 'PENDING', scheduledAt, snoozedUntil: null, attempts: 0, leaseOwner: null, leaseUntil: null,
            deliveryGeneration: { increment: 1 }, revision: { increment: 1 },
          },
        });
        context.result.reminders++;
      }
    }
  }
  const stale = existing.filter((row) => row.status === 'PENDING' && !wanted.has(`${row.integrationId}:${row.leadMinutes}`)
    && (context.onlyIntegration === null || row.integrationId === context.onlyIntegration)).map((row) => row.id);
  if (stale.length) {
    await tx.reminder.updateMany({ where: { userId: context.userId, id: { in: stale } }, data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } } });
  }
}

async function syncEvents(tx: Tx, context: Context, actionId: string, draft: Plan): Promise<void> {
  const schedule: Schedule = { recurrence: draft.recurrence, anchorDate: draft.anchorDate, untilDate: draft.untilDate };
  const recurring = draft.recurrence !== null;
  const wanted = recurring ? occurrences(schedule, context.today, context.horizon) : [draft.anchorDate];
  const events = await tx.event.findMany({ where: { userId: context.userId, actionId }, select: { id: true, occurrenceKey: true, status: true, dueDate: true } });
  const stale = events.filter((event) => {
    if (event.status !== 'UPCOMING' || wanted.includes(event.occurrenceKey)) return false;
    const due = event.dueDate ? iso(event.dueDate) : null;
    return !recurring || !due || due >= context.today || !isOccurrence(schedule, due);
  }).map((event) => event.id);
  if (stale.length) {
    await tx.reminder.updateMany({
      where: { userId: context.userId, eventId: { in: stale }, status: 'PENDING' },
      data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } },
    });
    await tx.event.updateMany({ where: { userId: context.userId, id: { in: stale } }, data: { status: 'CANCELLED', revision: { increment: 1 } } });
    context.result.cancelled += stale.length;
  }
  for (const key of wanted) {
    const found = events.find((event) => event.occurrenceKey === key);
    let eventId: string;
    if (!found) {
      eventId = (await tx.event.create({ data: { userId: context.userId, actionId, occurrenceKey: key, dueDate: day(key) }, select: { id: true } })).id;
      context.result.events++;
    } else if (found.status === 'CANCELLED') {
      await tx.event.update({ where: { id: found.id }, data: { status: 'UPCOMING', revision: { increment: 1 } } });
      eventId = found.id;
      context.result.events++;
    } else if (found.status === 'UPCOMING') {
      eventId = found.id;
    } else {
      continue;
    }
    await syncReminders(tx, context, eventId, key, draft.leadMinutes, draft.clock);
  }
  await tx.action.update({ where: { id: actionId }, data: { materializedUntil: recurring ? day(context.horizon) : null } });
}

function actionData(draft: ActionDraft, timezone: string) {
  return {
    kind: draft.kind, title: draft.title,
    amount: draft.amount === null ? null : new Prisma.Decimal(draft.amount), currency: draft.amount === null ? null : draft.currency,
    recurrence: draft.recurrence, anchorDate: day(draft.anchorDate), untilDate: draft.untilDate ? day(draft.untilDate) : null,
    anchorTime: null, timezone, leadMinutes: [...draft.leadMinutes],
  };
}

export async function syncObligations(tx: Tx, input: SyncInput): Promise<SyncResult> {
  const context = contextFor(input.userId, input.timezone, input.now, await activeIntegrations(tx, input.userId));
  const keys = new Set(input.drafts.map((draft) => draft.sourceKey));
  const existing = await tx.obligation.findMany({ where: { userId: input.userId, documentId: input.documentId }, select: { id: true, sourceKey: true } });
  const dropped = existing.filter((row) => !keys.has(row.sourceKey)).map((row) => row.id);
  if (dropped.length) context.result.cancelled += await cancelObligations(tx, input.userId, { obligationIds: dropped });
  for (const draft of input.drafts) {
    const fields = {
      versionId: input.versionId, metadataId: input.metadataId, title: draft.title, counterparty: draft.counterparty,
      startDate: draft.startDate ? day(draft.startDate) : null, endDate: draft.endDate ? day(draft.endDate) : null, noticePeriodDays: draft.noticePeriodDays,
    };
    const obligation = await tx.obligation.upsert({
      where: { documentId_sourceKey: { documentId: input.documentId, sourceKey: draft.sourceKey } },
      create: { userId: input.userId, documentId: input.documentId, sourceKey: draft.sourceKey, status: 'ACTIVE', ...fields },
      update: { ...fields, status: 'ACTIVE', revision: { increment: 1 } },
      select: { id: true, actions: { select: { id: true, kind: true } } },
    });
    context.result.obligations++;
    const kinds = new Set(draft.actions.map((action) => action.kind));
    await cancelActions(tx, input.userId, obligation.actions.filter((action) => !kinds.has(action.kind)).map((action) => action.id));
    for (const actionDraft of draft.actions) {
      const matched = obligation.actions.find((action) => action.kind === actionDraft.kind);
      const data = actionData(actionDraft, input.timezone);
      const actionId = matched
        ? (await tx.action.update({ where: { id: matched.id }, data: { ...data, status: 'ACTIVE', revision: { increment: 1 } }, select: { id: true } })).id
        : (await tx.action.create({ data: { userId: input.userId, obligationId: obligation.id, ...data }, select: { id: true } })).id;
      context.result.actions++;
      await syncEvents(tx, context, actionId, { ...actionDraft, clock: DEFAULT_CLOCK });
    }
  }
  return context.result;
}

function planOf(action: ActionSchedule): Plan | null {
  if (!action.anchorDate) return null;
  return {
    recurrence: action.recurrence, anchorDate: iso(action.anchorDate), untilDate: action.untilDate ? iso(action.untilDate) : null,
    leadMinutes: action.leadMinutes, clock: clockOf(action.anchorTime),
  };
}

export async function materializeAction(tx: Tx, action: ActionSchedule, integrations: string[], now: Date): Promise<SyncResult> {
  const context = contextFor(action.userId, safeTimezone(action.timezone), now, integrations);
  const plan = planOf(action);
  if (plan) await syncEvents(tx, context, action.id, plan);
  return context.result;
}

export async function syncEventReminders(tx: Tx, action: ActionSchedule, eventId: string, due: Date, integrations: string[], now: Date): Promise<void> {
  const context = contextFor(action.userId, safeTimezone(action.timezone), now, integrations);
  await syncReminders(tx, context, eventId, iso(due), action.leadMinutes, clockOf(action.anchorTime));
}

const LIVE_EVENT = (userId: string): Prisma.EventWhereInput => ({
  userId, status: 'UPCOMING', dueDate: { not: null },
  action: { status: 'ACTIVE', obligation: { status: 'ACTIVE', document: { deletedAt: null, purgedAt: null } } },
});

export async function backfillRemindersForIntegration(tx: Tx, userId: string, integrationId: string, now: Date): Promise<SyncResult> {
  const result = emptyResult();
  const events = await tx.event.findMany({
    where: LIVE_EVENT(userId), select: { id: true, dueDate: true, action: { select: ACTION_SCHEDULE_SELECT } }, orderBy: { dueDate: 'asc' },
  });
  for (const event of events) {
    const context = contextFor(userId, safeTimezone(event.action.timezone), now, [integrationId], integrationId);
    await syncReminders(tx, context, event.id, iso(event.dueDate!), event.action.leadMinutes, clockOf(event.action.anchorTime));
    result.reminders += context.result.reminders;
  }
  return result;
}

export async function rescheduleUserReminders(tx: Tx, userId: string, timezone: string, now: Date): Promise<{ moved: number; cancelled: number }> {
  const zone = safeTimezone(timezone);
  const rows = await tx.reminder.findMany({
    where: { userId, status: 'PENDING', snoozedUntil: null, event: { status: 'UPCOMING', dueDate: { not: null } } },
    select: { id: true, leadMinutes: true, scheduledAt: true, event: { select: { dueDate: true, action: { select: { anchorTime: true } } } } },
  });
  const outcome = { moved: 0, cancelled: 0 };
  const expired: string[] = [];
  for (const row of rows) {
    const [hour, minute] = clockOf(row.event.action.anchorTime);
    const scheduledAt = reminderAt(iso(row.event.dueDate!), row.leadMinutes, zone, hour, minute);
    if (scheduledAt <= now) {
      expired.push(row.id);
    } else if (scheduledAt.getTime() !== row.scheduledAt.getTime()) {
      await tx.reminder.update({ where: { id: row.id }, data: { scheduledAt, revision: { increment: 1 } } });
      outcome.moved++;
    }
  }
  if (expired.length) {
    await tx.reminder.updateMany({
      where: { userId, id: { in: expired }, status: 'PENDING' }, data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } },
    });
    outcome.cancelled = expired.length;
  }
  return outcome;
}
