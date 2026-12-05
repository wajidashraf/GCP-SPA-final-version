import test from 'node:test';
import assert from 'node:assert/strict';

const calendar = { schemaVersion: 1, version: 'MY-test-1', siteId: 'site-1', timeZone: 'Asia/Kuala_Lumpur', coverageStart: '2026-01-01', coverageEnd: '2026-12-31', holidays: [{ date: '2026-11-09', name: 'Approved observed fixture' }], weekendDays: [0, 6], approved: true };
const duration = (amount, unit = 'hours') => ({ amount, unit, basis: 'business' });
const rule = (stepKey = 'verifier_approval', enabled = true) => ({ stepKey, enabled, duration: duration(8), reminder: { enabled: true, hoursBeforeDue: 2 }, breachEmail: true });
const policy = (overrides = {}) => ({ schemaVersion: 1, version: 'policy-1', siteId: 'site-1', category: null, matter: null, calendarVersion: calendar.version, rules: [rule()], ...overrides });
const start = (instanceId, overrides = {}) => ({ instanceId, stepKey: 'verifier_approval', cycle: 1, assignmentGeneration: 'assignment-1', responsibleContacts: [{ contactId: 'person-a', displayName: 'A', email: 'a@example.test' }], policyVersion: 'policy-1', calendarVersion: calendar.version, rule: rule(), ...overrides });
const event = (operationId, at, overrides = {}) => ({ operationId, type: 'submitted', at, actorContactId: 'requester-1', ...overrides });
const options = (now) => ({ now, calendars: { [calendar.version]: calendar } });
const engine = () => import('../dist/src/sla/stepEngine.js');
const time = () => import('../dist/src/sla/businessCalendar.js');

test('closing a step retains an in-flight lease so accepted or unknown transport can be recorded honestly', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-02T01:00:00Z';
  let doc = applySlaEvent(createSlaTracking('request', 'site-1', at), event('create', at), [start('one')], options(at));
  doc.notifications.push({ id: 'mail', instanceId: 'one', deadlineRevision: 1, kind: 'reminder', contactId: 'person-a', dueAt: doc.steps[0].dueAt, status: 'leased', leaseId: 'inflight', attempts: 1, createdAt: at });
  doc = applySlaEvent(doc, event('done', at, { completeInstanceIds: ['one'] }), [], options(at));
  assert.equal(doc.notifications[0].status, 'leased');
  assert.equal(doc.notifications[0].leaseId, 'inflight');
});

test('business days preserve MYT time while skipping weekend and approved observed holiday', async () => {
  const { calculateDueAt } = await time();
  assert.equal(calculateDueAt('2026-11-06T07:12:34.567Z', duration(1, 'days'), calendar), '2026-11-10T07:12:34.567Z');
});

test('eligible hours use all 24 hours and cross MYT midnight rather than UTC midnight', async () => {
  const { calculateDueAt } = await time();
  assert.equal(calculateDueAt('2026-11-06T15:00:00.000Z', duration(8), calendar), '2026-11-09T23:00:00.000Z');
  assert.equal(calculateDueAt('2026-11-05T01:00:00.000Z', duration(24), calendar), '2026-11-06T01:00:00.000Z');
});

test('nonbusiness starts distinguish one day from 24 eligible hours', async () => {
  const { calculateDueAt } = await time();
  assert.equal(calculateDueAt('2026-11-07T07:00:00.000Z', duration(1, 'days'), calendar), '2026-11-10T07:00:00.000Z');
  assert.equal(calculateDueAt('2026-11-07T07:00:00.000Z', duration(24), calendar), '2026-11-10T16:00:00.000Z');
});

test('fractional eligible hours use exact minute precision and reminder subtraction skips closed dates', async () => {
  const { calculateDueAt, addBusinessHours } = await time();
  assert.equal(calculateDueAt('2026-11-06T15:45:00.000Z', duration(0.5), calendar), '2026-11-09T16:15:00.000Z');
  assert.equal(addBusinessHours('2026-11-09T17:00:00.000Z', -4, calendar), '2026-11-06T13:00:00.000Z');
});

test('calendar coverage and approval failures are explicit rather than silently assuming working dates', async () => {
  const { calculateDueAt, eligibleBusinessMinutes } = await time();
  assert.throws(() => calculateDueAt('2026-12-31T10:00:00.000Z', duration(24), calendar), /coverage/i);
  assert.throws(() => calculateDueAt('2026-11-06T10:00:00.000Z', duration(8), { ...calendar, approved: false }), /approved/i);
  assert.throws(() => eligibleBusinessMinutes('2025-12-31T00:00:00.000Z', '2026-01-01T00:00:00.000Z', calendar), /coverage/i);
});

test('actual and exceeded eligible metrics preserve exact-deadline and late-weekend distinction', async () => {
  const { calculateSlaMetrics } = await time();
  const due = '2026-11-06T16:00:00.000Z';
  const onTime = calculateSlaMetrics('2026-11-06T08:00:00.000Z', due, due, calendar);
  assert.equal(onTime.actualBusinessMinutes, 480);
  assert.equal(onTime.exceededBusinessMinutes, 0);
  assert.equal(onTime.isLate, false);
  const late = calculateSlaMetrics('2026-11-06T08:00:00.000Z', due, '2026-11-07T04:00:00.000Z', calendar);
  assert.equal(late.isLate, true);
  assert.equal(late.exceededBusinessMinutes, 0);
  assert.equal(late.elapsedOverdueMinutes, 720);
});

test('policy validation rejects invalid durations, duplicate stages and malformed calendar dates', async () => {
  const { validatePolicy, validateCalendar } = await import('../dist/src/sla/policy.js');
  for (const bad of [duration(0), duration(1.1, 'days'), duration(0.001)]) {
    assert.throws(() => validatePolicy(policy({ rules: [{ ...rule(), duration: bad }] })), /duration|minute|positive|whole/i);
  }
  assert.throws(() => validatePolicy(policy({ rules: [rule(), rule()] })), /duplicate/i);
  assert.throws(() => validateCalendar({ ...calendar, holidays: [{ date: '2026-02-30', name: 'bad' }] }), /date/i);
  assert.throws(() => validateCalendar({ ...calendar, weekendDays: [5, 6] }), /weekend/i);
  assert.deepEqual(validatePolicy(policy()), policy());
});

test('policy resolution selects exact scope and rejects ambiguous equally specific policies', async () => {
  const { resolvePolicy } = await import('../dist/src/sla/policy.js');
  const general = policy();
  const category = policy({ version: 'category', category: 4 });
  const exact = policy({ version: 'exact', category: 4, matter: 7 });
  assert.equal(resolvePolicy([general, exact, category], { siteId: 'site-1', category: 4, matter: 7 }).version, 'exact');
  assert.equal(resolvePolicy([general], { siteId: 'other', category: 4, matter: 7 }), null);
  assert.throws(() => resolvePolicy([general, policy({ version: 'duplicate' })], { siteId: 'site-1', category: 4, matter: 7 }), /ambiguous/i);
});

test('engine freezes budget and responsible snapshots without mutating input', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  const original = createSlaTracking('request-1', 'site-1', at);
  const inputStart = start('verifier-1');
  const result = applySlaEvent(original, event('submit-1', at), [inputStart], options(at));
  assert.equal(original.steps.length, 0);
  assert.equal(result.steps[0].dueAt, '2026-11-05T09:00:00.000Z');
  inputStart.rule.duration.amount = 99;
  inputStart.responsibleContacts[0].displayName = 'Changed';
  assert.equal(result.steps[0].rule.duration.amount, 8);
  assert.equal(result.steps[0].responsibleContacts[0].displayName, 'A');
});

test('duplicate operations reconcile and operation reuse with different payload is rejected', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  const ev = event('submit-1', at);
  const starts = [start('verifier-1')];
  const result = applySlaEvent(createSlaTracking('request-1', 'site-1', at), ev, starts, options(at));
  assert.deepEqual(applySlaEvent(result, ev, starts, options('2026-11-05T02:00:00.000Z')), result);
  assert.throws(() => applySlaEvent(result, { ...ev, type: 'other' }, starts, options(at)), /operation.*payload|idempotency/i);
});

test('repeated availability never resets active due and disabled predecessor does not block enabled next stage', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit-1', at), [start('booking', { stepKey: 'engagement_booking', rule: rule('engagement_booking', false) }), start('reviewer', { stepKey: 'reviewer_approval', rule: rule('reviewer_approval') })], options(at));
  assert.equal(doc.steps.length, 1);
  doc = applySlaEvent(doc, event('availability-2', '2026-11-05T03:00:00.000Z'), [start('reviewer', { stepKey: 'reviewer_approval', rule: rule('reviewer_approval') })], options('2026-11-05T03:00:00.000Z'));
  assert.equal(doc.steps.length, 1);
  assert.equal(doc.steps[0].dueAt, '2026-11-05T09:00:00.000Z');
});

test('parallel section/person completions retain other pending signatures and row references', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  const make = (id, stage, contactId) => start(id, { stepKey: stage, rule: rule(stage), responsibleContacts: [{ contactId }] });
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('available', at), [make('prepare-a', 'prepare_signature', 'a'), make('confirm-a', 'confirm_signature', 'a'), make('confirm-b', 'confirm_signature', 'b')], options(at));
  const done = '2026-11-05T06:00:00.000Z';
  doc = applySlaEvent(doc, event('signature-a', done, { type: 'signature_saved', completeInstanceIds: ['prepare-a'], signatureReferences: { 'prepare-a': 'signature-row-1' } }), [], options(done));
  assert.equal(doc.steps.find(s => s.instanceId === 'prepare-a').status, 'completed');
  assert.equal(doc.steps.find(s => s.instanceId === 'prepare-a').signatureId, 'signature-row-1');
  assert.equal(doc.steps.find(s => s.instanceId === 'confirm-a').status, 'active');
  assert.equal(doc.steps.find(s => s.instanceId === 'confirm-b').status, 'active');
});

test('threshold closure cancels remaining instances and preserves late completed cycle history', async () => {
  const { createSlaTracking, applySlaEvent, getSlaSummary } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  const signature = (id, contactId) => start(id, { stepKey: 'confirm_signature', rule: rule('confirm_signature'), responsibleContacts: [{ contactId }] });
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('available', at), [signature('first', 'a'), signature('second', 'b')], options(at));
  const done = '2026-11-05T11:00:00.000Z';
  doc = applySlaEvent(doc, event('threshold-met', done, { completeInstanceIds: ['first'], cancelInstanceIds: ['second'], reason: 'Threshold met; pending action unavailable' }), [start('rereview', { stepKey: 'reviewer_rereview', cycle: 2, rule: rule('reviewer_rereview') })], options(done));
  assert.equal(doc.steps[0].outcome, 'completed_late');
  assert.equal(doc.steps[0].metrics.exceededBusinessMinutes, 120);
  assert.equal(doc.steps[1].status, 'cancelled');
  const summary = getSlaSummary(doc, done, { [calendar.version]: calendar });
  assert.equal(summary.activeCount, 1);
  assert.equal(summary.completedLateCount, 1);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.hasActiveBreach, false);
});

test('engine rejects unknown completions and future or backwards event instants', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  const doc = createSlaTracking('request-1', 'site-1', at);
  assert.throws(() => applySlaEvent(doc, event('missing', at, { completeInstanceIds: ['missing'] }), [], options(at)), /instance/i);
  assert.throws(() => applySlaEvent(doc, event('future', '2026-11-05T02:00:00.000Z'), [], options(at)), /future/i);
  assert.throws(() => applySlaEvent(doc, event('past', '2026-11-04T02:00:00.000Z'), [], options(at)), /before|chronolog/i);
});

test('disabled unconfigured budgets are valid and create no clock', async () => {
  const { validatePolicy } = await import('../dist/src/sla/policy.js');
  const { createSlaTracking, applySlaEvent } = await engine();
  const unconfigured = { ...rule('verifier_approval', false), duration: duration(0), reminder: { enabled: false, hoursBeforeDue: 0 } };
  assert.equal(validatePolicy(policy({ rules: [unconfigured] })).rules[0].duration.amount, 0);
  const at = '2026-11-05T01:00:00.000Z';
  const doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit-1', at), [start('disabled', { rule: unconfigured })], options(at));
  assert.equal(doc.steps.length, 0);
  assert.throws(() => validatePolicy(policy({ rules: [{ ...unconfigured, enabled: true }] })), /positive/i);
});

test('unavailable frozen calendar yields explicit summary diagnostics and retains visible active breach', async () => {
  const { createSlaTracking, applySlaEvent, getSlaSummary } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  const doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit-1', at), [start('first')], options(at));
  const summary = getSlaSummary(doc, '2026-11-05T10:00:00.000Z', {});
  assert.equal(summary.unavailableCount, 1);
  assert.equal(summary.hasActiveBreach, true);
  assert.equal(summary.steps[0].metrics, null);
  assert.match(summary.steps[0].unavailableReason, /calendar.*unavailable/i);
});

test('natural action identity prevents renamed callbacks from opening duplicate shared-stage clocks', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit-1', at), [start('first')], options(at));
  const later = '2026-11-05T02:00:00.000Z';
  doc = applySlaEvent(doc, event('repeat', later), [start('renamed', { assignmentGeneration: 'changed' })], options(later));
  assert.equal(doc.steps.length, 1);
  assert.equal(doc.steps[0].startedAt, at);
});

test('a completed business action closes honestly when the frozen calendar is unavailable', async () => {
  const { createSlaTracking, applySlaEvent, getSlaSummary } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit', at), [start('first')], options(at));
  const done = '2026-11-05T10:00:00.000Z';
  doc = applySlaEvent(doc, event('done', done, { completeInstanceIds: ['first'] }), [], { now: done, calendars: {} });
  assert.equal(doc.steps[0].status, 'completed');
  assert.equal(doc.steps[0].outcome, 'completed_late');
  assert.equal(doc.steps[0].metrics, undefined);
  assert.match(doc.steps[0].metricsUnavailableReason, /calendar.*unavailable/i);
  assert.equal(getSlaSummary(doc, done, {}).unavailableCount, 1);
});

test('audited recalculation preserves the original deadline, budget, start and earlier breach', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit', at), [start('first')], options(at));
  const changed = '2026-11-05T10:00:00.000Z';
  const changes = [{ instanceId: 'first', policyVersion: 'policy-2', calendarVersion: calendar.version, rule: { ...rule(), duration: duration(16) }, reason: 'Approved budget revision' }];
  doc = applySlaEvent(doc, event('recalculate', changed, { deadlineChanges: changes }), [], options(changed));
  const step = doc.steps[0];
  assert.equal(step.startedAt, at);
  assert.equal(step.dueAt, '2026-11-05T17:00:00.000Z');
  assert.equal(step.deadlineRevision, 2);
  assert.equal(step.deadlineRevisions[0].dueAt, '2026-11-05T09:00:00.000Z');
  assert.equal(step.deadlineRevisions[0].rule.duration.amount, 8);
  assert.equal(step.deadlineRevisions[0].wasBreached, true);
  assert.equal(step.everBreached, true);
  assert.equal(step.deadlineRevisions[1].reason, 'Approved budget revision');
});

test('subminute positive budgets cannot round into immediate zero-budget breaches', async () => {
  const { validatePolicy } = await import('../dist/src/sla/policy.js');
  assert.throws(() => validatePolicy(policy({ rules: [{ ...rule(), duration: duration(1e-12) }] })), /minute/i);
});

test('business instants reject offsets and invalid UTC dates', async () => {
  const { calculateDueAt } = await time();
  assert.throws(() => calculateDueAt('2026-11-05T09:00:00+08:00', duration(8), calendar), /UTC/i);
  assert.throws(() => calculateDueAt('2026-02-30T01:00:00.000Z', duration(8), calendar), /invalid/i);
});

test('reminder before availability is skipped while completion at due remains on time', async () => {
  const { createSlaTracking, applySlaEvent } = await engine();
  const at = '2026-11-05T01:00:00.000Z';
  let doc = applySlaEvent(createSlaTracking('request-1', 'site-1', at), event('submit', at), [start('first', { rule: { ...rule(), reminder: { enabled: true, hoursBeforeDue: 12 } } })], options(at));
  assert.equal(doc.steps[0].reminderAt, null);
  const due = '2026-11-05T09:00:00.000Z';
  doc = applySlaEvent(doc, event('done', due, { completeInstanceIds: ['first'] }), [], options(due));
  assert.equal(doc.steps[0].outcome, 'completed_on_time');
});
