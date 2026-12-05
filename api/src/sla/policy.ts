import { SLA_STEP_KEYS } from './types.js';
import type { BusinessCalendar, SlaDuration, SlaPolicy, SlaRule } from './types.js';

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a nonempty string.`);
}

function boolean(value: unknown, label: string): void {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
}

export function validateDuration(value: unknown): SlaDuration {
  const duration = record(value, 'Duration');
  if (duration.basis !== 'business' || !['days', 'hours'].includes(String(duration.unit))) throw new Error('Duration must use business days or hours.');
  if (typeof duration.amount !== 'number' || !Number.isFinite(duration.amount) || duration.amount <= 0) throw new Error('Duration must be positive.');
  if (duration.unit === 'days' && !Number.isSafeInteger(duration.amount)) throw new Error('Day duration must use whole days.');
  if (duration.unit === 'hours' && (!exactMinutes(duration.amount) || Math.round(duration.amount * 60) < 1)) throw new Error('Hour duration must represent positive exact whole minutes.');
  return structuredClone(value) as SlaDuration;
}

function exactMinutes(hours: number): boolean {
  return Number.isSafeInteger(Math.round(hours * 60)) && Math.abs(hours * 60 - Math.round(hours * 60)) < 1e-8;
}

export function validateRule(value: unknown): SlaRule {
  const rule = record(value, 'Rule');
  if (!SLA_STEP_KEYS.includes(rule.stepKey as typeof SLA_STEP_KEYS[number])) throw new Error('Unsupported SLA step key.');
  boolean(rule.enabled, 'Enabled');
  if (rule.enabled) validateDuration(rule.duration);
  else if (rule.duration !== undefined) {
    const duration = record(rule.duration, 'Duration');
    if (duration.amount !== undefined && duration.amount !== 0) validateDuration(duration);
    else if (duration.basis !== 'business' || !['days', 'hours'].includes(String(duration.unit))) throw new Error('Duration must use business days or hours.');
  }
  const reminder = record(rule.reminder, 'Reminder');
  boolean(reminder.enabled, 'Reminder enabled');
  if (typeof reminder.hoursBeforeDue !== 'number' || !Number.isFinite(reminder.hoursBeforeDue) || reminder.hoursBeforeDue < 0 || !exactMinutes(reminder.hoursBeforeDue)) throw new Error('Reminder must use nonnegative exact minute hours.');
  boolean(rule.breachEmail, 'Breach email');
  return structuredClone(value) as SlaRule;
}

export function validatePolicy(value: unknown): SlaPolicy {
  const policy = record(value, 'Policy');
  if (policy.schemaVersion !== 1) throw new Error('Unsupported policy schema version.');
  for (const key of ['version', 'siteId', 'calendarVersion']) text(policy[key], key);
  for (const key of ['category', 'matter']) {
    if (policy[key] !== null && !Number.isSafeInteger(policy[key])) throw new Error(`${key} must be an integer or null.`);
  }
  if (!Array.isArray(policy.rules)) throw new Error('Policy rules must be an array.');
  const seen = new Set<string>();
  for (const raw of policy.rules) {
    const rule = validateRule(raw);
    if (seen.has(rule.stepKey)) throw new Error('Duplicate SLA step rule.');
    seen.add(rule.stepKey);
  }
  return structuredClone(value) as SlaPolicy;
}

export function validateCalendar(value: unknown): BusinessCalendar {
  const calendar = record(value, 'Calendar');
  if (calendar.schemaVersion !== 1) throw new Error('Unsupported calendar schema version.');
  text(calendar.version, 'Calendar version');
  text(calendar.siteId, 'Calendar site');
  if (calendar.timeZone !== 'Asia/Kuala_Lumpur') throw new Error('Calendar time zone must be Asia/Kuala_Lumpur.');
  const date = (raw: unknown): string => {
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(Date.parse(`${raw}T00:00:00.000Z`)) || new Date(`${raw}T00:00:00.000Z`).toISOString().slice(0, 10) !== raw) throw new Error('Invalid calendar date.');
    return raw;
  };
  const first = date(calendar.coverageStart);
  const last = date(calendar.coverageEnd);
  if (first > last) throw new Error('Calendar coverage start must precede end.');
  if (!Array.isArray(calendar.weekendDays) || calendar.weekendDays.length !== 2 || calendar.weekendDays[0] !== 0 || calendar.weekendDays[1] !== 6) throw new Error('Calendar weekend days must be [0,6].');
  if (!Array.isArray(calendar.holidays)) throw new Error('Calendar holidays must be an approved date list.');
  const seen = new Set<string>();
  for (const raw of calendar.holidays) {
    const holiday = record(raw, 'Holiday');
    const key = date(holiday.date);
    text(holiday.name, 'Holiday name');
    if (key < first || key > last) throw new Error('Holiday outside calendar coverage.');
    if (seen.has(key)) throw new Error('Duplicate holiday date.');
    seen.add(key);
  }
  boolean(calendar.approved, 'Calendar approved');
  return structuredClone(value) as BusinessCalendar;
}

export function resolvePolicy(policies: readonly SlaPolicy[], scope: { siteId: string; category: number | null; matter: number | null }): SlaPolicy | null {
  const matches = policies.map(validatePolicy).filter(policy => policy.siteId === scope.siteId && (policy.category === null || policy.category === scope.category) && (policy.matter === null || policy.matter === scope.matter));
  const rank = (policy: SlaPolicy): number => Number(policy.category !== null) + Number(policy.matter !== null);
  matches.sort((a, b) => rank(b) - rank(a));
  if (matches.length > 1 && rank(matches[0]) === rank(matches[1])) throw new Error('Ambiguous published SLA policies for this scope.');
  return matches[0] ?? null;
}
