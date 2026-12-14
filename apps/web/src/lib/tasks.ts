import { authClient } from './api.ts';
import { formatDay, formatMoney, leadLabel } from './review.ts';

export type ActionKind = 'PAYMENT' | 'RENEWAL' | 'CANCELLATION' | 'EXPIRY' | 'WARRANTY' | 'CUSTOM';
export type ActionStatus = 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
export type EventStatus = 'UPCOMING' | 'DONE' | 'SKIPPED' | 'CANCELLED';
export type SnoozePreset = '1h' | 'tomorrow' | '3d';

export interface TaskAction {
  id: string; kind: ActionKind; title: string; amount: number | null; currency: string | null; recurrence: string | null;
  anchorDate: string | null; untilDate: string | null; anchorTime: string | null; leadMinutes: number[]; status: ActionStatus; revision: string;
}

export interface TaskEvent {
  id: string; occurrenceKey: string; dueDate: string; status: EventStatus; completedAt: string | null; revision: string;
  nextReminderAt: string | null; snoozedUntil: string | null; hasSentReminder: boolean;
  action: TaskAction;
  obligation: { id: string; title: string; counterparty: string | null; documentId: string; documentTitle: string; docType: string | null };
}

export interface MoneyTotal { currency: string; amount: number }
export interface TaskSummary { overdue: number; dueToday: number; dueThisWeek: number; totalsByCurrency: MoneyTotal[]; hasChannel: boolean }
export interface TaskPage { items: TaskEvent[]; nextCursor: string | null; summary: TaskSummary }
export interface TaskCount { overdue: number; dueThisWeek: number }

export interface ActionPatch {
  expectedRevision: string; title?: string; kind?: ActionKind; amount?: number | null; currency?: string | null;
  anchorTime?: string | null; leadMinutes?: number[]; status?: 'ACTIVE' | 'PAUSED' | 'CANCELLED';
}

export interface TaskQuery {
  from?: string; to?: string; status?: ('UPCOMING' | 'DONE' | 'SKIPPED')[]; kind?: ActionKind[]; includeOverdue?: boolean; cursor?: string; limit?: number;
}

export const WEEK_DAYS = 7;
export const MAX_LEADS = 5;
export const LEAD_CHOICES = [43200, 20160, 10080, 4320, 1440, 0] as const;

export const KIND_LABELS: Record<ActionKind, string> = {
  PAYMENT: 'Thanh toán', RENEWAL: 'Gia hạn', CANCELLATION: 'Hủy / báo trước', EXPIRY: 'Hết hạn', WARRANTY: 'Bảo hành', CUSTOM: 'Việc khác',
};

export const KIND_FILTERS: { label: string; kinds: ActionKind[] }[] = [
  { label: 'Tất cả', kinds: [] },
  { label: 'Thanh toán', kinds: ['PAYMENT'] },
  { label: 'Gia hạn', kinds: ['RENEWAL'] },
  { label: 'Hết hạn', kinds: ['EXPIRY'] },
  { label: 'Hủy / báo trước', kinds: ['CANCELLATION'] },
  { label: 'Bảo hành', kinds: ['WARRANTY'] },
];

export const SNOOZE_CHOICES: { preset: SnoozePreset; label: string }[] = [
  { preset: '1h', label: '1 giờ nữa' },
  { preset: 'tomorrow', label: 'Ngày mai 9:00' },
  { preset: '3d', label: '3 ngày nữa, 9:00' },
];

export type TimelineRange = '30' | '90' | 'done';
export const TIMELINE_RANGES: { value: TimelineRange; label: string }[] = [
  { value: '30', label: '30 ngày tới' },
  { value: '90', label: '90 ngày tới' },
  { value: 'done', label: 'Đã xong & bỏ qua' },
];

export const TASKS_CHANGED = 'docflow:tasks-changed';

export function announceTasksChange(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(TASKS_CHANGED));
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

export function taskQueryString(query: TaskQuery): string {
  const params = new URLSearchParams();
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.status?.length) params.set('status', query.status.join(','));
  if (query.kind?.length) params.set('kind', query.kind.join(','));
  if (query.includeOverdue !== undefined) params.set('includeOverdue', String(query.includeOverdue));
  if (query.limit) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  return params.toString();
}

export const tasksApi = {
  list(userId: string, query: TaskQuery) {
    const search = taskQueryString(query);
    return authClient.request<TaskPage>(`/events${search ? `?${search}` : ''}`, {}, { asUser: userId });
  },
  count(userId: string) {
    return authClient.request<TaskCount>('/events/count', {}, { asUser: userId });
  },
  complete(userId: string, id: string, expectedRevision: string) {
    return authClient.request<TaskEvent>(`/events/${encodeURIComponent(id)}/complete`, post({ expectedRevision }), { asUser: userId });
  },
  reopen(userId: string, id: string, expectedRevision: string) {
    return authClient.request<TaskEvent>(`/events/${encodeURIComponent(id)}/reopen`, post({ expectedRevision }), { asUser: userId });
  },
  skip(userId: string, id: string, expectedRevision: string) {
    return authClient.request<TaskEvent>(`/events/${encodeURIComponent(id)}/skip`, post({ expectedRevision }), { asUser: userId });
  },
  snooze(userId: string, id: string, expectedRevision: string, when: { preset: SnoozePreset } | { until: string }) {
    return authClient.request<TaskEvent>(`/events/${encodeURIComponent(id)}/snooze`, post({ expectedRevision, ...when }), { asUser: userId });
  },
  updateAction(userId: string, id: string, patch: ActionPatch) {
    return authClient.request<TaskAction>(`/actions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }, { asUser: userId });
  },
};

export function todayIn(timeZone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const parse = (value: string) => { const [y, m, d] = value.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((parse(to) - parse(from)) / 86_400_000);
}

export function dueLabel(due: string, today: string): { text: string; tone: 'overdue' | 'today' | 'soon' | 'later' } {
  const days = daysBetween(today, due);
  if (days < 0) return { text: `Quá hạn ${-days} ngày`, tone: 'overdue' };
  if (days === 0) return { text: 'Hôm nay', tone: 'today' };
  if (days === 1) return { text: 'Ngày mai', tone: 'soon' };
  return { text: `Còn ${days} ngày`, tone: days <= WEEK_DAYS ? 'soon' : 'later' };
}

export interface WeekGroups { overdue: TaskEvent[]; today: TaskEvent[]; upcoming: TaskEvent[] }

export function groupWeek(items: readonly TaskEvent[], today: string): WeekGroups {
  const end = addDays(today, WEEK_DAYS);
  const groups: WeekGroups = { overdue: [], today: [], upcoming: [] };
  for (const item of items) {
    if (item.status !== 'UPCOMING') continue;
    if (item.dueDate < today) groups.overdue.push(item);
    else if (item.dueDate === today) groups.today.push(item);
    else if (item.dueDate <= end) groups.upcoming.push(item);
  }
  return groups;
}

export interface TimelineDay { date: string; items: TaskEvent[] }
export interface TimelineMonth { key: string; label: string; days: TimelineDay[] }

export function groupTimeline(items: readonly TaskEvent[]): TimelineMonth[] {
  const months: TimelineMonth[] = [];
  for (const item of items) {
    const key = item.dueDate.slice(0, 7);
    let month = months[months.length - 1];
    if (!month || month.key !== key) {
      const [year, value] = key.split('-');
      month = { key, label: `Tháng ${Number(value)}/${year}`, days: [] };
      months.push(month);
    }
    let day = month.days[month.days.length - 1];
    if (!day || day.date !== item.dueDate) {
      day = { date: item.dueDate, items: [] };
      month.days.push(day);
    }
    day.items.push(item);
  }
  return months;
}

const WEEKDAYS = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];

export function dayHeading(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]}, ${formatDay(date)}`;
}

export function totalsLabel(totals: readonly MoneyTotal[]): string {
  return totals.length ? totals.map((total) => formatMoney(total.amount, total.currency)).join(' + ') : '—';
}

export function snoozedLabel(iso: string, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', hourCycle: 'h23' };
  let parts: Intl.DateTimeFormatPart[];
  try { parts = new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).formatToParts(new Date(iso)); }
  catch { parts = new Intl.DateTimeFormat('en-GB', options).formatToParts(new Date(iso)); }
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `Hoãn tới ${get('hour')}:${get('minute')} ${get('day')}/${get('month')}`;
}

export function leadsLabel(leads: readonly number[]): string {
  return leads.length ? `Nhắc ${[...leads].sort((a, b) => b - a).map(leadLabel).join(', ')}` : 'Không nhắc';
}

export function normalizeLeads(leads: readonly number[]): number[] {
  return [...new Set(leads)].sort((a, b) => b - a);
}

export function timelineQuery(range: TimelineRange, kinds: ActionKind[], today: string): TaskQuery {
  if (range === 'done') return { status: ['DONE', 'SKIPPED'], kind: kinds, limit: 50 };
  return { from: today, to: addDays(today, Number(range)), kind: kinds, includeOverdue: false, limit: 50 };
}

export function badgeCount(count: TaskCount | null): number {
  return count ? count.overdue + count.dueThisWeek : 0;
}

export function replaceTask(items: readonly TaskEvent[], next: TaskEvent): TaskEvent[] {
  return items.map((item) => (item.id === next.id ? next : item));
}

export const SNOOZE_MAX_DAYS = 90;

export function toLocalDateTimeInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function defaultSnoozeInput(now = new Date()): { value: string; min: string; max: string } {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return {
    value: toLocalDateTimeInput(tomorrow),
    min: toLocalDateTimeInput(new Date(now.getTime() + 2 * 60_000)),
    max: toLocalDateTimeInput(new Date(now.getTime() + SNOOZE_MAX_DAYS * 86_400_000)),
  };
}
