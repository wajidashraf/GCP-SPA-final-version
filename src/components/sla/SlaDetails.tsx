import { Check, Clock3, RefreshCw } from 'lucide-react';
import Modal from 'react-bootstrap/Modal';
import type { SlaRequestSummary } from '../../types/sla';
import SlaStatus from './SlaStatus';
import { formatSlaDate, isActiveSlaBreach, slaHistoricalResult, slaPerson, slaRemaining, slaStageLabel } from './presentation';
import { slaTimelineInstances } from './timelinePresentation';

export default function SlaDetails({ show, onHide, summary, now, loading, error, onRefresh }: {
  show: boolean; onHide: () => void; summary?: SlaRequestSummary; now: number | null;
  loading: boolean; error: string | null; onRefresh: () => void;
}) {
  const rows = summary ? slaTimelineInstances(summary) : [];
  const activeIds = new Set(summary?.active.map(row => row.instanceId));
  return <Modal show={show} onHide={onHide} size="lg" centered scrollable className="sla-modal no-print" aria-labelledby="sla-details-modal-title">
    <Modal.Header closeButton><Modal.Title as="h2" id="sla-details-modal-title">SLA details</Modal.Title></Modal.Header>
    <Modal.Body>
      <div className="sla-modal-toolbar"><SlaStatus summary={summary} now={now} loading={loading} error={error} />
        <button type="button" className="vd-btn-secondary" onClick={onRefresh} disabled={loading}><RefreshCw size={14} aria-hidden="true" /> Refresh SLA</button>
      </div>
      {error || summary?.error ? <p className="sla-note" role="status">{error || summary?.error}</p> : null}
      <p className="sla-note">Deadlines use Malaysia time. Saturday, Sunday and approved holidays are excluded. Parallel signatories have independent deadlines.</p>
      {summary?.trackingState === 'not_tracked' ? <p className="sla-note">This request has no enrolled SLA tracking.</p> : null}
      {summary && !rows.length && summary.trackingState === 'tracked' ? <p className="sla-note">No SLA stages have been recorded.</p> : null}
      {rows.length ? <>
        <p className="sla-timeline-summary">{summary!.active.length} active · {summary!.history.length} historical · {summary!.historicalBreachCount} historical breach{summary!.historicalBreachCount === 1 ? '' : 'es'}</p>
        <ol className="sla-timeline" aria-label="SLA stage timeline">
          {rows.map(row => {
            const active = activeIds.has(row.instanceId);
            const breached = active && isActiveSlaBreach(row, now);
            const state = breached ? 'breached' : active ? 'active' : row.state === 'cancelled' ? 'cancelled' : row.completedLate || row.breached ? 'late' : 'completed';
            const result = active ? breached ? 'SLA Breached' : row.dueAt ? slaRemaining(row.dueAt, now) : 'Deadline unavailable' : slaHistoricalResult(row);
            return <li key={row.instanceId} className={`sla-timeline-item is-${state}`}>
              <span className="sla-timeline-marker" aria-hidden="true">{state === 'completed' ? <Check size={13} /> : <Clock3 size={13} />}</span>
              <div className="sla-timeline-card">
                <div className="sla-timeline-heading"><h3>{slaStageLabel(row.stepKey)}</h3><span className={breached || state === 'late' ? 'sla-status sla-status-breached' : 'sla-timeline-result'}>{result}</span></div>
                <p className="sla-timeline-person">{slaPerson(row)}</p>
                <dl className="sla-timeline-dates"><div><dt>Started</dt><dd>{formatSlaDate(row.startedAt)}</dd></div><div><dt>Due</dt><dd>{formatSlaDate(row.dueAt)}</dd></div>
                  {row.completedAt ? <div><dt>Completed</dt><dd>{formatSlaDate(row.completedAt)}</dd></div> : null}
                </dl>
                <p className="sla-timeline-metrics">{row.actualBusinessHours == null ? 'Business-time metrics unavailable' : `${row.actualBusinessHours.toLocaleString(undefined, { maximumFractionDigits: 2 })} business hours actual`}
                  {row.exceededBusinessHours == null ? '' : ` · ${row.exceededBusinessHours.toLocaleString(undefined, { maximumFractionDigits: 2 })} hours exceeded`}</p>
                {!active && row.state === 'cancelled' && row.breached ? <p className="sla-note">Earlier breach retained.</p> : null}
              </div>
            </li>;
          })}
        </ol>
      </> : null}
    </Modal.Body>
    <Modal.Footer><button type="button" className="vd-btn-secondary" onClick={onHide}>Close</button></Modal.Footer>
  </Modal>;
}
