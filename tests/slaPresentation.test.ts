import assert from 'node:assert/strict';
import test from 'node:test';
import { isActiveSlaBreach, slaHistoricalResult, slaPresentationState } from '../src/components/sla/presentation.ts';
import type { SlaInstanceSummary, SlaRequestSummary } from '../src/types/sla.ts';

const due = '2026-11-02T02:00:00.000Z';
const instance: SlaInstanceSummary = { instanceId: 'one', stepKey: 'verifier_approval', state: 'active', startedAt: '2026-11-02T01:00:00Z', dueAt: due, breached: false };
const summary = (overrides: Partial<SlaRequestSummary> = {}): SlaRequestSummary => ({ requestId: 'one', trackingState: 'tracked', active: [instance], history: [], historicalBreachCount: 0, ...overrides });

test('a saved overdue active deadline stays breached when archived calendar metrics are unavailable', () => {
  assert.equal(slaPresentationState(summary({ trackingState: 'unavailable', error: 'Archived calendar unavailable' }), Date.parse(due) + 1), 'breached');
  assert.equal(slaPresentationState(summary(), null), 'active');
  assert.equal(slaPresentationState(summary({ active: [{ ...instance, breached: true }], trackingState: 'unavailable' }), null), 'breached');
});

test('exact due time is on the boundary and unavailable metrics never create a success result', () => {
  assert.equal(slaPresentationState(summary({ trackingState: 'unavailable' }), Date.parse(due)), 'unavailable');
  assert.equal(slaPresentationState(summary({ active: [{ ...instance, dueAt: null }] }), Date.parse(due)), 'deadline_unavailable');
  assert.equal(slaPresentationState(summary({ trackingState: 'not_tracked', active: [] }), Date.parse(due)), 'not_tracked');
});

test('completed and cancelled historical breaches do not produce an active breach badge', () => {
  const history = [{ ...instance, state: 'completed', completedAt: due, breached: true, completedLate: true }];
  assert.equal(slaPresentationState(summary({ active: [], history, historicalBreachCount: 1 }), Date.parse(due) + 1), 'inactive');
  assert.equal(isActiveSlaBreach({ ...instance, state: 'cancelled', breached: true }, Date.parse(due) + 1), false);
  assert.equal(slaHistoricalResult({ ...instance, state: 'completed', completedAt: due }), 'Completion timing unavailable');
});
