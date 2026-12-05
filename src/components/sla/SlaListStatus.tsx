import { AlertTriangle, Clock3 } from 'lucide-react';
import type { SlaRequestSummary } from '../../types/sla';
import { listSlaLabel } from './listPresentation';
import '../../styles/sla.css';

export default function SlaListStatus({ summary, now, error }: {
  summary?: SlaRequestSummary; now: number | null; error: string | null;
}) {
  const label = listSlaLabel(summary, now, error);
  if (!label) return null;
  const Icon = label.kind === 'breached' ? AlertTriangle : Clock3;
  return <div className="sla-list-summary">
    <span className={`sla-status sla-status-${label.kind}`} title={error || summary?.error}>
      <Icon size={12} aria-hidden="true" />{label.text}
    </span>
  </div>;
}
