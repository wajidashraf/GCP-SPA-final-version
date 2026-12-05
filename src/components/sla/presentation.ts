import { slaStages } from '../../types/sla.ts';
import type { SlaInstanceSummary, SlaRequestSummary } from '../../types/sla';

const mytFormatter = new Intl.DateTimeFormat('en-MY', {
  timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: 'short', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export const slaStageLabel = (key: string) => slaStages.find(stage => stage.key === key)?.label ?? key;

export function formatSlaDate(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Unavailable';
  return `${mytFormatter.format(new Date(value))} MYT`;
}

export function isActiveSlaBreach(instance: SlaInstanceSummary, now: number | null): boolean {
  if (instance.completedAt || ['cancelled', 'completed', 'unavailable', 'not_applicable'].includes(instance.state)) return false;
  const due = instance.dueAt ? Date.parse(instance.dueAt) : NaN;
  return instance.breached || (now !== null && Number.isFinite(due) && now > due);
}

/** A saved active deadline remains authoritative when optional metrics cannot load. */
export function slaPresentationState(summary: SlaRequestSummary | undefined, now: number | null, error?: string | null):
  'breached' | 'unavailable' | 'not_tracked' | 'inactive' | 'active' | 'deadline_unavailable' {
  if (summary?.active.some(instance => isActiveSlaBreach(instance, now))) return 'breached';
  if (error || !summary || summary.trackingState === 'unavailable') return 'unavailable';
  if (summary.trackingState === 'not_tracked') return 'not_tracked';
  if (!summary.active.length) return 'inactive';
  if (summary.active.some(instance => instance.state === 'unavailable')) return 'unavailable';
  return summary.active.some(instance => instance.dueAt && Number.isFinite(Date.parse(instance.dueAt))) ? 'active' : 'deadline_unavailable';
}

/** The countdown is wall-clock time to the server-issued deadline, not a business-hour estimate. */
export function slaRemaining(dueAt: string | null, now: number | null): string {
  const due = dueAt ? Date.parse(dueAt) : NaN;
  if (!Number.isFinite(due) || now === null) return 'Remaining time unavailable';
  const delta = due - now;
  if (delta === 0) return 'Due now';
  const minutes = Math.max(1, Math.ceil(Math.abs(delta) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainder = minutes % 60;
  const text = [days ? `${days}d` : '', hours ? `${hours}h` : '', !days && remainder ? `${remainder}m` : ''].filter(Boolean).join(' ');
  return delta < 0 ? `${text} past due` : `${text} remaining`;
}

export function slaPerson(instance: SlaInstanceSummary): string {
  return instance.responsibleName || instance.groupLabel ||
    (instance.responsibleContactId ? `Contact ${instance.responsibleContactId}` : 'Shared stage');
}

export function slaHistoricalResult(instance: SlaInstanceSummary): string {
  if (instance.state === 'cancelled') return 'Cancelled / no longer available';
  if (!instance.completedAt) return instance.state.replace(/_/g, ' ');
  const completed = Date.parse(instance.completedAt);
  const due = instance.dueAt ? Date.parse(instance.dueAt) : NaN;
  if (instance.completedLate === true || (Number.isFinite(completed) && Number.isFinite(due) && completed > due)) return 'Completed late';
  if (instance.completedLate === false && Number.isFinite(completed) && Number.isFinite(due)) return 'Completed on time';
  return 'Completion timing unavailable';
}
