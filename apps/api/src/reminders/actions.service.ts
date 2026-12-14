import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fieldError } from '../common/field-error';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { ACTION_SCHEDULE_SELECT, activeIntegrations, cancelActions, materializeAction } from '../obligations/obligation-sync';
import { clockTime, parseClock } from '../obligations/schedule';
import { ObligationsQuery, UpdateActionDto } from './reminders.dto';
import { ACTION_ITEM_SELECT, ActionItem, actionItem, isoDay } from './reminders-view';

const NOT_FOUND = 'Không tìm thấy lịch nhắc.';
const STALE_ACTION = 'Lịch nhắc này vừa được cập nhật ở nơi khác. Vui lòng tải lại.';
const MAX_OBLIGATIONS = 200;

export interface ObligationItem {
  id: string;
  title: string;
  counterparty: string | null;
  status: 'ACTIVE' | 'NEEDS_REVIEW' | 'COMPLETED' | 'CANCELLED';
  startDate: string | null;
  endDate: string | null;
  noticePeriodDays: number | null;
  revision: string;
  documentId: string;
  documentTitle: string;
  docType: string | null;
  actions: (ActionItem & { nextDueDate: string | null })[];
}

@Injectable()
export class ActionsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async obligations(userId: string, query: ObligationsQuery): Promise<{ items: ObligationItem[] }> {
    const rows = await this.prisma.obligation.findMany({
      where: {
        userId, status: query.status ?? 'ACTIVE', ...(query.documentId ? { documentId: query.documentId } : {}),
        document: { deletedAt: null, purgedAt: null },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_OBLIGATIONS,
      select: {
        id: true, title: true, counterparty: true, status: true, startDate: true, endDate: true, noticePeriodDays: true, revision: true, documentId: true,
        document: { select: { title: true, typeCode: true } },
        actions: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { ...ACTION_ITEM_SELECT, events: { where: { status: 'UPCOMING' }, orderBy: [{ dueDate: 'asc' }], take: 1, select: { dueDate: true } } },
        },
      },
    });
    return {
      items: rows.map((row) => ({
        id: row.id, title: row.title, counterparty: row.counterparty, status: row.status,
        startDate: row.startDate ? isoDay(row.startDate) : null, endDate: row.endDate ? isoDay(row.endDate) : null,
        noticePeriodDays: row.noticePeriodDays, revision: row.revision.toString(), documentId: row.documentId,
        documentTitle: row.document.title, docType: row.document.typeCode,
        actions: row.actions.map(({ events, ...action }) => ({ ...actionItem(action), nextDueDate: events[0]?.dueDate ? isoDay(events[0].dueDate) : null })),
      })),
    };
  }

  async update(userId: string, id: string, input: UpdateActionDto, now = new Date()): Promise<ActionItem> {
    return this.prisma.$transaction(async (tx) => {
      await lockUserFiles(tx, userId);
      const action = await tx.action.findFirst({
        where: { id, userId, obligation: { document: { deletedAt: null, purgedAt: null } } },
        select: { ...ACTION_SCHEDULE_SELECT, status: true, revision: true, amount: true, currency: true, obligation: { select: { status: true } } },
      });
      if (!action) throw new NotFoundException(NOT_FOUND);
      if (action.obligation.status !== 'ACTIVE' || (action.status !== 'ACTIVE' && action.status !== 'PAUSED')) {
        throw new ConflictException('Lịch nhắc này đã kết thúc, không thể sửa.');
      }
      if (action.revision.toString() !== input.expectedRevision) throw new ConflictException(STALE_ACTION);

      const data: Prisma.ActionUpdateInput = {};
      if (input.title !== undefined) data.title = input.title;
      if (input.kind !== undefined) data.kind = input.kind;
      if (input.amount !== undefined || input.currency !== undefined) {
        const amount = input.amount !== undefined ? input.amount : action.amount === null ? null : Number(action.amount.toString());
        const currency = input.currency !== undefined ? input.currency : action.currency;
        if ((amount === null) !== (currency === null)) throw fieldError('currency', 'Nhập cả số tiền và tiền tệ, hoặc bỏ trống cả hai.');
        data.amount = amount === null ? null : new Prisma.Decimal(amount);
        data.currency = currency;
      }
      if (input.anchorTime !== undefined) data.anchorTime = input.anchorTime === null ? null : clockTime(parseClock(input.anchorTime)!);
      if (input.leadMinutes !== undefined) data.leadMinutes = [...input.leadMinutes].sort((a, b) => b - a);
      const nextStatus = input.status ?? action.status;
      if (nextStatus !== 'CANCELLED' && nextStatus !== action.status) data.status = nextStatus;
      if (Object.keys(data).length) {
        await tx.action.update({ where: { id }, data: { ...data, revision: { increment: 1 } } });
      }
      if (nextStatus === 'CANCELLED') {
        await cancelActions(tx, userId, [id]);
      } else if (nextStatus === 'ACTIVE') {
        const fresh = await tx.action.findUniqueOrThrow({ where: { id }, select: ACTION_SCHEDULE_SELECT });
        await materializeAction(tx, fresh, await activeIntegrations(tx, userId), now);
      }
      return actionItem(await tx.action.findUniqueOrThrow({ where: { id }, select: ACTION_ITEM_SELECT }));
    });
  }
}
