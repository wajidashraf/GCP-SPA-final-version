import type { SlaInstanceSummary, SlaRequestSummary } from '../../types/sla';
import { slaStages } from '../../types/sla.ts';
import { isActiveSlaBreach, slaPerson, slaPresentationState, slaRemaining, slaStageLabel } from './presentation.ts';

export function compactSlaLabel(summary: SlaRequestSummary | undefined, now: number | null, error?: string | null):
  { kind: 'pending' | 'breached' | 'unavailable'; text: string } | null {
  const state = slaPresentationState(summary, now, error);
  if (state === 'not_tracked' || state === 'inactive') return null;
  if (state === 'unavailable' || state === 'deadline_unavailable' || !summary) return { kind: 'unavailable', text: 'SLA deadline unavailable' };
  const candidates = state === 'breached' ? summary.active.filter(row => isActiveSlaBreach(row, now)) : summary.active;
  const dated = candidates.filter(row => row.dueAt && Number.isFinite(Date.parse(row.dueAt)));
  const next = [...dated].sort((a, b) => Date.parse(a.dueAt!) - Date.parse(b.dueAt!))[0] ?? candidates[0];
  if (!next) return null;
  const remaining = next.dueAt && now !== null ? `: ${slaRemaining(next.dueAt, now)}` : '';
  const others = summary.active.length - 1;
  return { kind: state === 'breached' ? 'breached' : 'pending',
    text: `${state === 'breached' ? 'SLA Breached · ' : ''}${slaStageLabel(next.stepKey)}${remaining}${others ? ` (+${others} other active)` : ''}` };
}

/** Parallel people stay separate; a current instance takes precedence over a stale history copy. */
export function slaTimelineInstances(summary: SlaRequestSummary): SlaInstanceSummary[] {
  const rows = new Map([...summary.history, ...summary.active].map(row => [row.instanceId, row]));
  const start = (row: SlaInstanceSummary) => Number.isFinite(Date.parse(row.startedAt)) ? Date.parse(row.startedAt) : Infinity;
  const order = (row: SlaInstanceSummary) => slaStages.findIndex(stage => stage.key === row.stepKey);
  return [...rows.values()].sort((a, b) => start(a) - start(b) || order(a) - order(b) ||
    slaPerson(a).localeCompare(slaPerson(b)) || a.instanceId.localeCompare(b.instanceId));
}
