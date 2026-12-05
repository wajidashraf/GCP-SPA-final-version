import { AlertTriangle, Clock3 } from 'lucide-react';
import type { SlaRequestSummary } from '../../types/sla';
import { compactSlaLabel } from './timelinePresentation';
import '../../styles/sla.css';

export default function SlaTimeLabel({ summary, now, loading, error }: {
  summary?: SlaRequestSummary; now: number | null; loading: boolean; error: string | null;
}) {
  if (!summary && loading && !error) return null;
  const label = compactSlaLabel(summary, now, error);
  if (!label) return null;
  const Icon = label.kind === 'breached' ? AlertTriangle : Clock3;
  return <span className={`sla-status sla-status-${label.kind} sla-time-label no-print`} title={error || undefined}>
    <Icon size={13} aria-hidden="true" />{label.text}
  </span>;
}
