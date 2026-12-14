export const HORIZON_DAYS = 90;
export const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const REMINDER_HOUR = 9;
const MAX_STEPS = 2_000;

export interface Recurrence { freq: 'MONTHLY' | 'YEARLY'; interval: number; byMonthDay: number | null }
export interface Schedule { recurrence: string | null; anchorDate: string; untilDate: string | null }

const RULE = /^FREQ=(MONTHLY|YEARLY)(?:;INTERVAL=([1-9]\d?))?(?:;BYMONTHDAY=([1-9]|[12]\d|3[01]))?$/;

export function parseRecurrence(rule: string | null): Recurrence | null {
  if (!rule) return null;
  const match = RULE.exec(rule);
  if (!match) return null;
  return { freq: match[1] as Recurrence['freq'], interval: match[2] ? Number(match[2]) : 1, byMonthDay: match[3] ? Number(match[3]) : null };
}

export function formatRecurrence(recurrence: Recurrence): string {
  return `FREQ=${recurrence.freq};INTERVAL=${recurrence.interval}${recurrence.byMonthDay ? `;BYMONTHDAY=${recurrence.byMonthDay}` : ''}`;
}

function parts(date: string): [number, number, number] {
  const [year, month, day] = date.split('-').map(Number);
  return [year, month, day];
}

function format(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = parts(date);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function occurrenceAt(anchor: string, recurrence: Recurrence, index: number): string {
  const [year, month, day] = parts(anchor);
  const step = recurrence.freq === 'MONTHLY' ? recurrence.interval : recurrence.interval * 12;
  const total = year * 12 + (month - 1) + index * step;
  const targetYear = Math.floor(total / 12);
  const targetMonth = total % 12 + 1;
  return format(targetYear, targetMonth, Math.min(recurrence.byMonthDay ?? day, daysInMonth(targetYear, targetMonth)));
}

export function occurrences(schedule: Schedule, from: string, to: string): string[] {
  const recurrence = parseRecurrence(schedule.recurrence);
  if (!recurrence) return [schedule.anchorDate];
  const end = schedule.untilDate && schedule.untilDate < to ? schedule.untilDate : to;
  const found: string[] = [];
  for (let index = 0; index < MAX_STEPS; index++) {
    const date = occurrenceAt(schedule.anchorDate, recurrence, index);
    if (date > end) break;
    if (date >= schedule.anchorDate && date >= from) found.push(date);
  }
  return found;
}

export function isOccurrence(schedule: Schedule, date: string): boolean {
  const recurrence = parseRecurrence(schedule.recurrence);
  if (!recurrence) return date === schedule.anchorDate;
  if (date < schedule.anchorDate || (schedule.untilDate !== null && date > schedule.untilDate)) return false;
  return occurrences(schedule, date, date).includes(date);
}

export function safeTimezone(timeZone: string | null | undefined): string {
  if (!timeZone) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return timeZone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function offsetMs(instant: number, timeZone: string): number {
  const values = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(values.find((part) => part.type === type)?.value ?? 0);
  const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return local - Math.floor(instant / 1000) * 1000;
}

export function zonedTime(date: string, hour: number, minute: number, timeZone: string): Date {
  const zone = safeTimezone(timeZone);
  const [year, month, day] = parts(date);
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetMs(guess, zone);
  return new Date(guess - offsetMs(first, zone));
}

export type Clock = readonly [hour: number, minute: number];
export const DEFAULT_CLOCK: Clock = [REMINDER_HOUR, 0];
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseClock(value: string): Clock | null {
  const match = CLOCK.exec(value);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

export function clockOf(anchorTime: Date | null | undefined): Clock {
  return anchorTime ? [anchorTime.getUTCHours(), anchorTime.getUTCMinutes()] : DEFAULT_CLOCK;
}

export function clockTime(clock: Clock): Date {
  return new Date(Date.UTC(1970, 0, 1, clock[0], clock[1]));
}

export function formatClock(anchorTime: Date | null | undefined): string | null {
  if (!anchorTime) return null;
  const [hour, minute] = clockOf(anchorTime);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function reminderAt(due: string, leadMinutes: number, timeZone: string, anchorHour = REMINDER_HOUR, anchorMinute = 0): Date {
  return new Date(zonedTime(due, anchorHour, anchorMinute, timeZone).getTime() - leadMinutes * 60_000);
}

export function todayIn(timeZone: string, now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: safeTimezone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
