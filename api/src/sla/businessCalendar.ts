import { validateCalendar, validateDuration } from './policy.js';
import type { BusinessCalendar, SlaDuration, SlaMetrics } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const MYT_OFFSET_MS = 8 * 60 * MINUTE_MS;

export function parseUtcInstant(value: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) throw new Error('SLA instant must be an explicit UTC ISO timestamp.');
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 19) !== value.slice(0, 19)) throw new Error('Invalid UTC SLA instant.');
  return instant;
}

function prepare(calendar: BusinessCalendar): Set<string> {
  validateCalendar(calendar);
  if (!calendar.approved) throw new Error('An approved business calendar is required.');
  return new Set(calendar.holidays.map(holiday => holiday.date));
}

function localDate(instant: number): string {
  return new Date(instant + MYT_OFFSET_MS).toISOString().slice(0, 10);
}

function dayStart(instant: number): number {
  return Math.floor((instant + MYT_OFFSET_MS) / DAY_MS) * DAY_MS - MYT_OFFSET_MS;
}

function requireCoverage(instant: number, calendar: BusinessCalendar): void {
  const date = localDate(instant);
  if (date < calendar.coverageStart || date > calendar.coverageEnd) throw new Error(`Business calendar coverage unavailable for ${date}.`);
}

function eligible(instant: number, calendar: BusinessCalendar, holidays: Set<string>): boolean {
  requireCoverage(instant, calendar);
  const day = new Date(instant + MYT_OFFSET_MS).getUTCDay();
  return !calendar.weekendDays.includes(day as 0 | 6) && !holidays.has(localDate(instant));
}

export function addBusinessHours(startAt: string, hours: number, calendar: BusinessCalendar): string {
  const holidays = prepare(calendar);
  if (!Number.isFinite(hours) || !Number.isSafeInteger(Math.round(hours * 60)) || Math.abs(hours * 60 - Math.round(hours * 60)) > 1e-8) throw new Error('Business hours must represent exact whole minutes.');
  let cursor = parseUtcInstant(startAt);
  requireCoverage(cursor, calendar);
  let remaining = Math.abs(Math.round(hours * 60)) * MINUTE_MS;
  while (remaining > 0) {
    // At midnight a backwards interval belongs to the preceding date.
    const intervalInstant = hours < 0 ? cursor - 1 : cursor;
    const boundary = dayStart(intervalInstant) + (hours < 0 ? 0 : DAY_MS);
    if (eligible(intervalInstant, calendar, holidays)) {
      const available = Math.abs(boundary - cursor);
      const used = Math.min(remaining, available);
      cursor += hours < 0 ? -used : used;
      remaining -= used;
    } else {
      cursor = boundary;
    }
  }
  requireCoverage(cursor, calendar);
  return new Date(cursor).toISOString();
}

export function calculateDueAt(startAt: string, duration: SlaDuration, calendar: BusinessCalendar): string {
  validateDuration(duration);
  if (duration.unit === 'hours') return addBusinessHours(startAt, duration.amount, calendar);
  const holidays = prepare(calendar);
  let cursor = parseUtcInstant(startAt);
  requireCoverage(cursor, calendar);
  let remaining = duration.amount;
  while (remaining > 0) {
    cursor += DAY_MS;
    if (eligible(cursor, calendar, holidays)) remaining--;
  }
  return new Date(cursor).toISOString();
}

export function eligibleBusinessMinutes(startAt: string, endAt: string, calendar: BusinessCalendar): number {
  const holidays = prepare(calendar);
  let cursor = parseUtcInstant(startAt);
  const end = parseUtcInstant(endAt);
  if (end < cursor) throw new Error('SLA interval end cannot precede start.');
  requireCoverage(cursor, calendar);
  requireCoverage(end, calendar);
  let elapsed = 0;
  while (cursor < end) {
    const next = Math.min(dayStart(cursor) + DAY_MS, end);
    if (eligible(cursor, calendar, holidays)) elapsed += next - cursor;
    cursor = next;
  }
  return elapsed / MINUTE_MS;
}

export function calculateSlaMetrics(startAt: string, dueAt: string, endAt: string, calendar: BusinessCalendar): SlaMetrics {
  const start = parseUtcInstant(startAt);
  const due = parseUtcInstant(dueAt);
  const end = parseUtcInstant(endAt);
  if (due < start) throw new Error('SLA due instant cannot precede start.');
  const isLate = end > due;
  return {
    evaluatedAt: new Date(end).toISOString(),
    actualBusinessMinutes: eligibleBusinessMinutes(startAt, endAt, calendar),
    exceededBusinessMinutes: isLate ? eligibleBusinessMinutes(dueAt, endAt, calendar) : 0,
    elapsedOverdueMinutes: Math.max(0, end - due) / MINUTE_MS,
    isLate,
  };
}
