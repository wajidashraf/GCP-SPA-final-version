import assert from 'node:assert/strict';
import test from 'node:test';
import { retainRequestedSlaSummaries } from '../src/shared/slaSummaryState.ts';
import { listSlaLabel } from '../src/components/sla/listPresentation.ts';
import type { SlaRequestSummary } from '../src/types/sla.ts';

const now = Date.parse('2026-11-06T02:00:00Z');
const active: SlaRequestSummary = {
  requestId: 'active', trackingState: 'tracked', active: [{
    instanceId: 'issued', stepKey: 'verifier_approval', state: 'active',
    startedAt: '2026-11-06T01:00:00Z', dueAt: '2026-11-06T03:00:00Z', breached: false,
  }], history: [], historicalBreachCount: 0,
};

test('a failed refresh retains known active evidence and exposes the failure instead of an on-time label', () => {
  const previous = new Map([[active.requestId, active]]);
  const retained = retainRequestedSlaSummaries(previous, ['active', 'unknown']);
  assert.equal(retained.get('active'), active);
  assert.deepEqual(listSlaLabel(retained.get('active'), now, 'Refresh failed'), {
    kind: 'unavailable', text: 'SLA deadline unavailable',
  });
  assert.equal(listSlaLabel(retained.get('unknown'), now, 'Refresh failed'), null);
  assert.equal(previous.size, 1);
});

test('a failed refresh after paging drops evidence for IDs outside the current subscription', () => {
  const retained = retainRequestedSlaSummaries(new Map([['active', active]]), ['another-request']);
  assert.equal(retained.size, 0);
  assert.equal(listSlaLabel(retained.get('another-request'), now, 'Refresh failed'), null);
});

test('a fresh inactive or untracked response clears the display and cannot revive an older clock on failure', () => {
  for (const trackingState of ['tracked', 'not_tracked'] as const) {
    const latest: SlaRequestSummary = { ...active, trackingState, active: [] };
    const retained = retainRequestedSlaSummaries(new Map([['active', latest]]), ['active']);
    assert.equal(listSlaLabel(retained.get('active'), now), null);
    assert.equal(listSlaLabel(retained.get('active'), now, 'Refresh failed'), null);
  }
});

test('a saved active deadline remains visibly breached across a failed refresh', () => {
  const retained = retainRequestedSlaSummaries(new Map([['active', active]]), ['active']);
  const label = listSlaLabel(retained.get('active'), Date.parse('2026-11-06T03:01:00Z'), 'Refresh failed');
  assert.equal(label?.kind, 'breached');
  assert.match(label?.text ?? '', /SLA Breached.*1m past due.*unavailable/);
});
