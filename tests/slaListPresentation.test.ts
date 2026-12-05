import assert from 'node:assert/strict';
import test from 'node:test';
import { listSlaLabel } from '../src/components/sla/listPresentation.ts';
import type { SlaInstanceSummary, SlaRequestSummary } from '../src/types/sla.ts';

const now = Date.parse('2026-11-06T02:00:00Z');
const instance: SlaInstanceSummary = {
  instanceId: 'issued-clock', stepKey: 'verifier_approval', state: 'active',
  startedAt: '2026-11-06T01:00:00Z', dueAt: '2026-11-06T03:00:00Z', breached: false,
};
const summary = (overrides: Partial<SlaRequestSummary> = {}): SlaRequestSummary => ({
  requestId: 'request', trackingState: 'tracked', active: [instance], history: [], historicalBreachCount: 0, ...overrides,
});

test('unknown rows stay silent during initial loading and batch failures', () => {
  assert.equal(listSlaLabel(undefined, now), null);
  assert.equal(listSlaLabel(undefined, now, 'Service offline'), null);
});

test('untracked and inactive rows stay silent even when the batch refresh fails', () => {
  for (const value of [
    summary({ trackingState: 'not_tracked', active: [] }),
    summary({ active: [] }),
    summary({ active: [], history: [{ ...instance, state: 'completed', completedAt: instance.dueAt, breached: true }], historicalBreachCount: 1 }),
    summary({ trackingState: 'unavailable', active: [], error: 'Tracking requires reconciliation' }),
  ]) {
    assert.equal(listSlaLabel(value, now), null);
    assert.equal(listSlaLabel(value, now, 'Service offline'), null);
  }
});

test('an issued active clock supplies a compact countdown from request evidence', () => {
  assert.deepEqual(listSlaLabel(summary(), now), { kind: 'pending', text: 'Verifier approval: 1h remaining' });
});

test('active refresh and metrics failures stay explicit without suggesting an on-time result', () => {
  for (const value of [summary(), summary({ trackingState: 'unavailable' })]) {
    assert.deepEqual(listSlaLabel(value, now, 'Archived metrics unavailable'), {
      kind: 'unavailable', text: 'SLA deadline unavailable',
    });
  }
  assert.deepEqual(listSlaLabel(summary({ active: [{ ...instance, dueAt: null }] }), now), {
    kind: 'unavailable', text: 'SLA deadline unavailable',
  });
});

test('known active breaches retain priority and explicitly disclose simultaneous failures', () => {
  const overdue = summary({ active: [{ ...instance, dueAt: '2026-11-06T01:55:00Z' }] });
  assert.deepEqual(listSlaLabel(overdue, now, 'Service offline'), {
    kind: 'breached', text: 'SLA Breached · Verifier approval: 5m past due · Some SLA details unavailable',
  });
  assert.deepEqual(listSlaLabel(summary({ trackingState: 'unavailable', active: [{ ...instance, breached: true }] }), now), {
    kind: 'breached', text: 'SLA Breached · Verifier approval: 1h remaining · Some SLA details unavailable',
  });
});
