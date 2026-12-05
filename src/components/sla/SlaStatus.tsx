import { AlertTriangle, Clock3 } from 'lucide-react';
import type { SlaRequestSummary } from '../../types/sla';
import { formatSlaDate, slaPresentationState, slaRemaining } from './presentation';
import '../../styles/sla.css';

type Props = { summary?: SlaRequestSummary; now: number | null; loading?: boolean; error?: string | null };

export default function SlaStatus({ summary, now, loading, error }: Props) {
  const state = slaPresentationState(summary, now, error);
  if (!summary && loading && !error) return <span className="sla-status sla-status-muted">Loading SLA…</span>;
  if (state === 'unavailable') {
    return <span className="sla-status sla-status-unavailable" title={error || summary?.error}>SLA unavailable</span>;
  }
  if (!summary) return <span className="sla-status sla-status-unavailable">SLA unavailable</span>;
  if (state === 'not_tracked') return null;
  if (state === 'inactive') return <span className="sla-status sla-status-muted">No active SLA</span>;
  const breached = state === 'breached';
  const unavailable = Boolean(error) || summary.trackingState === 'unavailable' || summary.active.some(instance => instance.state === 'unavailable');
  const dated = summary.active.filter(instance => instance.dueAt && Number.isFinite(Date.parse(instance.dueAt)));
  const nextDue = dated.reduce<string | null>((earliest, instance) =>
    !earliest || Date.parse(instance.dueAt!) < Date.parse(earliest) ? instance.dueAt : earliest, null);
  return (
    <div className="sla-list-summary">
      <span className={`sla-status ${breached ? 'sla-status-breached' : 'sla-status-pending'}`}>
        {breached ? <AlertTriangle size={12} aria-hidden="true" /> : <Clock3 size={12} aria-hidden="true" />}
        {breached ? 'SLA Breached' : nextDue ? 'SLA active' : 'Deadline unavailable'}
      </span>
      {unavailable ? <span className="sla-status sla-status-unavailable" title={error || summary.error}>Some SLA details unavailable</span> : null}
      {nextDue ? <><span className="sla-caption">Due {formatSlaDate(nextDue)}</span><span className="sla-caption">{slaRemaining(nextDue, now)} (elapsed time)</span></> : null}
    </div>
  );
}
