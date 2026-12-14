import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SNOOZE_MAX_DAYS, addDays, badgeCount, dayHeading, daysBetween, defaultSnoozeInput, dueLabel, groupTimeline, groupWeek, leadsLabel, normalizeLeads,
  replaceTask, snoozedLabel, taskQueryString, timelineQuery, toLocalDateTimeInput, todayIn, totalsLabel,
} from './tasks.ts';
import type { TaskEvent } from './tasks.ts';

const task = (id: string, dueDate: string, patch: Partial<TaskEvent> = {}): TaskEvent => ({
  id, occurrenceKey: dueDate, dueDate, status: 'UPCOMING', completedAt: null, revision: '1', nextReminderAt: null, snoozedUntil: null, hasSentReminder: false,
  action: { id: `a-${id}`, kind: 'PAYMENT', title: 'Đóng tiền', amount: null, currency: null, recurrence: null, anchorDate: dueDate, untilDate: null, anchorTime: null, leadMinutes: [0], status: 'ACTIVE', revision: '1' },
  obligation: { id: 'o', title: 'Hóa đơn', counterparty: null, documentId: 'd', documentTitle: 'hoa-don', docType: null },
  ...patch,
});

test('dates are counted in the user time zone and across months and years', () => {
  assert.equal(todayIn('Asia/Ho_Chi_Minh', new Date('2026-12-14T17:30:00Z')), '2026-12-15');
  assert.equal(todayIn('Europe/Paris', new Date('2026-12-14T17:30:00Z')), '2026-12-14');
  assert.equal(todayIn('Not/AZone', new Date('2026-12-14T17:30:00Z')), '2026-12-15', 'an unknown zone falls back to Vietnam');
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
  assert.equal(daysBetween('2026-12-30', '2027-01-02'), 3);
  assert.equal(dayHeading('2026-12-14'), 'Thứ hai, 14/12/2026');
});

test('due labels say overdue, today, tomorrow or days left', () => {
  assert.deepEqual(dueLabel('2026-12-12', '2026-12-14'), { text: 'Quá hạn 2 ngày', tone: 'overdue' });
  assert.deepEqual(dueLabel('2026-12-14', '2026-12-14'), { text: 'Hôm nay', tone: 'today' });
  assert.deepEqual(dueLabel('2026-12-15', '2026-12-14'), { text: 'Ngày mai', tone: 'soon' });
  assert.deepEqual(dueLabel('2026-12-17', '2026-12-14'), { text: 'Còn 3 ngày', tone: 'soon' });
  assert.deepEqual(dueLabel('2027-01-30', '2026-12-14'), { text: 'Còn 47 ngày', tone: 'later' });
});

test('the week view splits overdue, today and the next 7 days and drops the rest', () => {
  const groups = groupWeek([
    task('late', '2026-12-10'), task('now', '2026-12-14'), task('soon', '2026-12-18'), task('edge', '2026-12-21'), task('far', '2026-12-22'),
    task('done', '2026-12-15', { status: 'DONE' }),
  ], '2026-12-14');
  assert.deepEqual([groups.overdue, groups.today, groups.upcoming].map((items) => items.map((item) => item.id)), [['late'], ['now'], ['soon', 'edge']]);
});

test('the timeline groups by month then by day, in the order given', () => {
  const months = groupTimeline([task('a', '2026-12-20'), task('b', '2026-12-20'), task('c', '2026-12-31'), task('d', '2027-01-05')]);
  assert.deepEqual(months.map((month) => [month.label, month.days.map((day) => [day.date, day.items.map((item) => item.id)])]), [
    ['Tháng 12/2026', [['2026-12-20', ['a', 'b']], ['2026-12-31', ['c']]]],
    ['Tháng 1/2027', [['2027-01-05', ['d']]]],
  ]);
});

test('money totals, lead labels, snooze time and the badge are formatted for people', () => {
  assert.equal(totalsLabel([{ currency: 'VND', amount: 890500 }, { currency: 'USD', amount: 12.5 }]), '890.500 ₫ + 12,5 USD');
  assert.equal(totalsLabel([]), '—');
  assert.equal(leadsLabel([0, 10080, 4320]), 'Nhắc trước 7 ngày, trước 3 ngày, đúng ngày');
  assert.equal(leadsLabel([]), 'Không nhắc');
  assert.deepEqual(normalizeLeads([0, 1440, 0, 10080]), [10080, 1440, 0]);
  assert.equal(snoozedLabel('2026-12-15T02:00:00Z', 'Asia/Ho_Chi_Minh'), 'Hoãn tới 09:00 15/12');
  assert.equal(badgeCount({ overdue: 2, dueThisWeek: 3 }), 5);
  assert.equal(badgeCount(null), 0);
});

test('queries for the timeline ranges and history are built for the API', () => {
  assert.deepEqual(timelineQuery('30', ['PAYMENT'], '2026-12-14'), { from: '2026-12-14', to: '2027-01-13', kind: ['PAYMENT'], includeOverdue: false, limit: 50 });
  assert.deepEqual(timelineQuery('done', [], '2026-12-14'), { status: ['DONE', 'SKIPPED'], kind: [], limit: 50 });
  assert.equal(taskQueryString({ from: '2026-12-14', to: '2026-12-21', status: ['DONE', 'SKIPPED'], kind: ['PAYMENT', 'EXPIRY'], includeOverdue: false, limit: 20, cursor: 'abc' }),
    'from=2026-12-14&to=2026-12-21&status=DONE%2CSKIPPED&kind=PAYMENT%2CEXPIRY&includeOverdue=false&limit=20&cursor=abc');
  assert.equal(taskQueryString({}), '');
  const items = [task('a', '2026-12-20'), task('b', '2026-12-21')];
  assert.deepEqual(replaceTask(items, task('b', '2026-12-21', { status: 'DONE' })).map((item) => item.status), ['UPCOMING', 'DONE']);
});

test('custom snooze dialog prefills tomorrow 09:00 and bounds choices between 2 minutes and 90 days', () => {
  const now = new Date(2026, 11, 14, 21, 15, 0);
  assert.equal(toLocalDateTimeInput(now), '2026-12-14T21:15');
  const bounds = defaultSnoozeInput(now);
  assert.equal(bounds.value, '2026-12-15T09:00');
  assert.equal(bounds.min, '2026-12-14T21:17');
  assert.equal(new Date(bounds.max).getTime() > now.getTime() + (SNOOZE_MAX_DAYS - 1) * 86_400_000, true);
});
