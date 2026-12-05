import type { SlaRequestSummary } from '../../types/sla';
import { compactSlaLabel } from './timelinePresentation.ts';

/** List rows show only issued active clocks, including explicit failures for those clocks. */
export function listSlaLabel(summary: SlaRequestSummary | undefined, now: number | null, error?: string | null) {
  if (!summary || summary.trackingState === 'not_tracked' || !summary.active.length) return null;
  const failure = error || summary.error;
  const label = compactSlaLabel(summary, now, failure);
  const unavailable = Boolean(failure) || summary.trackingState === 'unavailable' ||
    summary.active.some(instance => instance.state === 'unavailable');
  if (label?.kind === 'breached' && unavailable) {
    return { ...label, text: `${label.text} · Some SLA details unavailable` };
  }
  return label;
}
