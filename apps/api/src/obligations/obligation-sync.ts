import { Prisma } from '@prisma/client';
import { ActionDraft, ObligationDraft } from './obligation-rules';
import { HORIZON_DAYS, Schedule, addDays, isOccurrence, occurrences, reminderAt, todayIn } from './schedule';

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

interface Context { userId: string; timezone: string; now: Date; today: string; horizon: string; integrations: string[]; result: SyncResult }

const day = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const iso = (value: Date): string => value.toISOString().slice(0, 10);

async function cancelActions(tx: Tx, userId: string, actionIds: string[]): Promise<void> {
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

async function syncReminders(tx: Tx, context: Context, eventId: string, due: string, leads: readonly number[], timezone: string): Promise<void> {
  const existing = await tx.reminder.findMany({ where: { userId: context.userId, eventId }, select: { id: true, integrationId: true, leadMinutes: true, status: true, scheduledAt: true } });
  const wanted = new Set<string>();
  for (const integrationId of context.integrations) {
    for (const lead of leads) {
      const scheduledAt = reminderAt(due, lead, timezone);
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
  const stale = existing.filter((row) => row.status === 'PENDING' && !wanted.has(`${row.integrationId}:${row.leadMinutes}`)).map((row) => row.id);
  if (stale.length) {
    await tx.reminder.updateMany({ where: { userId: context.userId, id: { in: stale } }, data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } } });
  }
}

async function syncEvents(tx: Tx, context: Context, actionId: string, draft: ActionDraft): Promise<void> {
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
    await syncReminders(tx, context, eventId, key, draft.leadMinutes, context.timezone);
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
  const today = todayIn(input.timezone, input.now);
  const integrations = await tx.integration.findMany({ where: { userId: input.userId, enabled: true, verifiedAt: { not: null } }, select: { id: true } });
  const context: Context = {
    userId: input.userId, timezone: input.timezone, now: input.now, today, horizon: addDays(today, HORIZON_DAYS),
    integrations: integrations.map((row) => row.id), result: { obligations: 0, actions: 0, events: 0, reminders: 0, cancelled: 0 },
  };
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
      await syncEvents(tx, context, actionId, actionDraft);
    }
  }
  return context.result;
}
