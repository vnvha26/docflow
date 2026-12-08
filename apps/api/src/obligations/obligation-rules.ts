import { ActionKind } from '@prisma/client';
import { addDays, formatRecurrence } from './schedule';

export type RuleValue = string | number | null;
export const DEFAULT_LEADS = [10_080, 4_320, 0];
export const WARRANTY_LEADS = [43_200, 10_080, 0];
const TITLE_MAX = 200;

export interface ActionDraft {
  kind: ActionKind;
  title: string;
  amount: number | null;
  currency: string | null;
  recurrence: string | null;
  anchorDate: string;
  untilDate: string | null;
  leadMinutes: number[];
}

export interface ObligationDraft {
  sourceKey: string;
  title: string;
  counterparty: string | null;
  startDate: string | null;
  endDate: string | null;
  noticePeriodDays: number | null;
  actions: ActionDraft[];
}

export const RULE_KEYS: Readonly<Record<string, readonly string[]>> = {
  UTILITY_BILL: ['bill.payment'],
  RENTAL_CONTRACT: ['rent.periodic_payment', 'rent.contract_end'],
  WARRANTY_PURCHASE: ['warranty.expiry'],
};

const UTILITY_WORDS: Record<string, string> = {
  ELECTRICITY: 'tiền điện', WATER: 'tiền nước', INTERNET: 'cước internet', TELECOM: 'cước viễn thông', SERVICE_FEE: 'phí dịch vụ',
};

const text = (value: RuleValue): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const date = (value: RuleValue): string | null => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);
const number = (value: RuleValue): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function clip(value: string): string {
  return value.length > TITLE_MAX ? `${value.slice(0, TITLE_MAX - 1).trimEnd()}…` : value;
}

function money(amount: number | null, currency: RuleValue): { amount: number | null; currency: string | null } {
  if (amount === null) return { amount: null, currency: null };
  return { amount: Math.round(amount * 100) / 100, currency: text(currency) ?? 'VND' };
}

function bill(fields: Record<string, RuleValue>): ObligationDraft[] {
  const due = date(fields.dueDate);
  if (!due || fields.paymentStatus === 'PAID') return [];
  const provider = text(fields.providerName);
  const detail = provider ?? text(fields.billingPeriod);
  const what = UTILITY_WORDS[String(fields.utilityKind)] ?? 'hóa đơn';
  const title = clip(`Thanh toán ${what}${detail ? ` (${detail})` : ''}`);
  return [{
    sourceKey: 'bill.payment', title, counterparty: provider, startDate: null, endDate: due, noticePeriodDays: null,
    actions: [{
      kind: 'PAYMENT', title, ...money(number(fields.totalAmount), fields.currency), recurrence: null, anchorDate: due, untilDate: null, leadMinutes: DEFAULT_LEADS,
    }],
  }];
}

function rental(fields: Record<string, RuleValue>, today: string): ObligationDraft[] {
  const drafts: ObligationDraft[] = [];
  const start = date(fields.startDate);
  const end = date(fields.endDate);
  const landlord = text(fields.landlordName);
  const address = text(fields.propertyAddress);
  const notice = number(fields.noticePeriodDays);
  const rent = number(fields.monthlyRent);
  const day = number(fields.paymentDayOfMonth) ?? (start ? Number(start.slice(8, 10)) : null);
  const cycle = number(fields.paymentCycleMonths) ?? 1;
  const anchor = start ?? today;
  if (rent !== null && day !== null && (!end || end >= anchor)) {
    const title = clip(`Tiền thuê nhà${address ? ` (${address})` : ''}`);
    drafts.push({
      sourceKey: 'rent.periodic_payment', title, counterparty: landlord, startDate: start, endDate: end, noticePeriodDays: null,
      actions: [{
        kind: 'PAYMENT', title: cycle > 1 ? clip(`Đóng tiền thuê nhà ${cycle} tháng`) : 'Đóng tiền thuê nhà tháng này',
        ...money(rent * cycle, fields.currency), recurrence: formatRecurrence({ freq: 'MONTHLY', interval: cycle, byMonthDay: day }),
        anchorDate: anchor, untilDate: end, leadMinutes: DEFAULT_LEADS,
      }],
    });
  }
  if (end) {
    const actions: ActionDraft[] = [];
    if (notice !== null && notice > 0) {
      actions.push({
        kind: 'RENEWAL', title: 'Hạn báo trước gia hạn/chấm dứt thuê nhà', amount: null, currency: null, recurrence: null,
        anchorDate: addDays(end, -notice), untilDate: null, leadMinutes: DEFAULT_LEADS,
      });
    }
    actions.push({ kind: 'EXPIRY', title: 'Hết hạn hợp đồng thuê nhà', amount: null, currency: null, recurrence: null, anchorDate: end, untilDate: null, leadMinutes: DEFAULT_LEADS });
    drafts.push({
      sourceKey: 'rent.contract_end', title: clip(`Hợp đồng thuê nhà${address ? ` (${address})` : ''} hết hạn`), counterparty: landlord,
      startDate: start && start <= end ? start : null, endDate: end, noticePeriodDays: notice, actions,
    });
  }
  return drafts;
}

function warranty(fields: Record<string, RuleValue>): ObligationDraft[] {
  const end = date(fields.warrantyEndDate);
  if (!end) return [];
  const item = text(fields.itemName);
  const purchased = date(fields.purchaseDate);
  const title = clip(`Hết hạn bảo hành${item ? ` ${item}` : ''}`);
  return [{
    sourceKey: 'warranty.expiry', title, counterparty: text(fields.sellerName), startDate: purchased && purchased <= end ? purchased : null,
    endDate: end, noticePeriodDays: null,
    actions: [{ kind: 'WARRANTY', title, amount: null, currency: null, recurrence: null, anchorDate: end, untilDate: null, leadMinutes: WARRANTY_LEADS }],
  }];
}

export function obligationDrafts(typeCode: string, fields: Record<string, RuleValue>, today: string): ObligationDraft[] {
  switch (typeCode) {
    case 'UTILITY_BILL': return bill(fields);
    case 'RENTAL_CONTRACT': return rental(fields, today);
    case 'WARRANTY_PURCHASE': return warranty(fields);
    default: return [];
  }
}
