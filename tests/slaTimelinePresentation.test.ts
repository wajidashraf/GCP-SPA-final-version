import assert from 'node:assert/strict';
import test from 'node:test';
import { compactSlaLabel, slaTimelineInstances } from '../src/components/sla/timelinePresentation.ts';
import type { SlaInstanceSummary, SlaRequestSummary } from '../src/types/sla.ts';

const now = Date.parse('2026-11-05T02:00:00Z');
const step = (id: string, dueAt: string, extra: Partial<SlaInstanceSummary> = {}): SlaInstanceSummary => ({
  instanceId: id, stepKey: 'prepare_signature', state: 'active', startedAt: '2026-11-05T01:00:00Z', dueAt, breached: false, ...extra,
});
const summary = (active: SlaInstanceSummary[], history: SlaInstanceSummary[] = []): SlaRequestSummary => ({
  requestId: 'request', trackingState: 'tracked', active, history, historicalBreachCount: 0,
});

test('one compact label selects the earliest parallel deadline without changing its assignments', () => {
  const active = [step('later', '2026-11-05T03:00:00Z'), step('first', '2026-11-05T02:15:00Z')];
  assert.deepEqual(compactSlaLabel(summary(active), now), { kind: 'pending', text: 'Prepare signature: 15m remaining (+1 other active)' });
  assert.equal(active[0].instanceId, 'later');
});

test('a saved breach stays visible when optional SLA data is unavailable', () => {
  const value = { ...summary([step('late', '2026-11-05T01:55:00Z')]), trackingState: 'unavailable' as const };
  assert.deepEqual(compactSlaLabel(value, now, 'Metrics unavailable'), { kind: 'breached', text: 'SLA Breached · Prepare signature: 5m past due' });
  assert.deepEqual(compactSlaLabel(value, null), { kind: 'unavailable', text: 'SLA deadline unavailable' });
});

test('inactive and untracked labels stay hidden while genuine load failures remain explicit', () => {
  assert.equal(compactSlaLabel(summary([]), now), null);
  assert.equal(compactSlaLabel({ ...summary([]), trackingState: 'not_tracked' }, now), null);
  assert.deepEqual(compactSlaLabel(undefined, now, 'Service offline'), { kind: 'unavailable', text: 'SLA deadline unavailable' });
});

test('timeline keeps independent parallel people and earlier completed or cancelled stages in chronological order', () => {
  const first = step('verified', '2026-11-05T01:00:00Z', { stepKey: 'verifier_approval', state: 'completed', startedAt: '2026-11-04T23:00:00Z', completedAt: '2026-11-05T00:00:00Z' });
  const cancelled = step('cancelled-person', '2026-11-05T03:00:00Z', { state: 'cancelled', responsibleName: 'Person B' });
  const active = step('active-person', '2026-11-05T03:00:00Z', { responsibleName: 'Person A' });
  const value = summary([active], [cancelled, first]);
  assert.deepEqual(slaTimelineInstances(value).map(row => row.instanceId), ['verified', 'active-person', 'cancelled-person']);
  assert.equal(value.history[0].instanceId, 'cancelled-person');
});
