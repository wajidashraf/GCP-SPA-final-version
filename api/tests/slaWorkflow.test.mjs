import test from 'node:test';
import assert from 'node:assert/strict';

const service = () => import('../dist/src/sla/workflowService.js');
const calendar = { schemaVersion: 1, version: 'cal-1', siteId: 'site', timeZone: 'Asia/Kuala_Lumpur', coverageStart: '2026-01-01', coverageEnd: '2026-12-31', holidays: [], weekendDays: [0, 6], approved: true };
const steps = ['verifier_approval', 'engagement_booking', 'reviewer_approval', 'requester_resubmission', 'reviewer_rereview', 'prepare_signature', 'confirm_signature', 'hoc_acceptance', 'acknowledgement', 'endorsement'];
const policy = { schemaVersion: 1, version: 'policy-1', siteId: 'site', category: null, matter: null, calendarVersion: calendar.version, rules: steps.map(stepKey => ({ stepKey, enabled: true, duration: { amount: 8, unit: 'hours', basis: 'business' }, reminder: { enabled: true, hoursBeforeDue: 2 }, breachEmail: true })) };
const identity = { contactId: 'owner', siteId: 'site' };

function fixture(overrides = {}) {
  let row = { gcp_requeststatus: 1, gcp_category: 1, gcp_mattertype: 2, _gcp_requestorname_value: 'owner', _gcp_company_value: 'company', gcp_acknowledgement: true, ...overrides };
  let version = 1;
  const state = { commits: [], authorizeCalls: [], contacts: {}, policy, calendars: { [calendar.version]: calendar }, evidence: {}, at: '2026-11-02T01:00:00.000Z', associatedValid: true, deny: false };
  const io = {
    now: () => state.at,
    readRequest: async () => ({ id: 'request', etag: `W/"${version}"`, row: structuredClone(row) }),
    authorize: async (action, request, actor) => { state.authorizeCalls.push(action); if (state.deny || actor.siteId !== 'site') throw new Error('Forbidden'); },
    loadConfiguration: async () => state.policy,
    loadCalendars: async () => state.calendars,
    resolveContacts: async key => state.contacts[key] ?? [{ contactId: key === 'requester_resubmission' || key === 'engagement_booking' ? 'owner' : 'staff' }],
    validateAssociatedData: async () => { if (!state.associatedValid) throw new Error('Required child records missing'); },
    getSignatureEvidence: async () => state.evidence,
    commit: async (id, etag, body, signature) => { assert.equal(etag, `W/"${version}"`); state.commits.push({ id, etag, body, signature }); row = { ...row, ...body }; version++; },
  };
  state.run = async (action, input = {}, actor = identity) => (await service()).executeWorkflowAction('request', action, { operationId: `op-${action}-${state.commits.length}`, ...input }, actor, io);
  state.io = io;
  state.row = () => row;
  state.document = () => JSON.parse(row.gcp_slatrackingjson);
  return state;
}

test('saving reviewer comments records the real actor without resetting an active review deadline', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  await f.run('verify', { status: 2, comment: 'Ready' });
  await f.run('booking_created');
  f.row().gcp_requeststatus = 3;
  const due = f.document().steps.find(step => step.stepKey === 'reviewer_approval').dueAt;
  await f.run('save_review_comments', { reviewerComments: '[{"type":"text","text":"Saved comment"}]' });
  assert.equal(f.document().steps.find(step => step.stepKey === 'reviewer_approval').dueAt, due);
  assert.equal(f.row()['gcp_Reviewedby@odata.bind'], '/contacts(owner)');
  assert.equal(f.row().gcp_requeststatus, 3);
  assert.equal(f.row().gcp_reviewercomments, '[{"type":"text","text":"Saved comment"}]');
});

test('cancellation and rebooking retain the original issued reviewer deadline', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  await f.run('verify', { status: 2, comment: 'Ready' });
  await f.run('booking_created');
  f.row().gcp_requeststatus = 3;
  const original = f.document().steps.find(step => step.stepKey === 'reviewer_approval');
  f.at = '2026-11-03T01:00:00Z';
  await f.run('booking_cancelled');
  await f.run('booking_created');
  const current = f.document().steps.filter(step => step.stepKey === 'reviewer_approval');
  assert.equal(current.length, 1);
  assert.equal(current[0].dueAt, original.dueAt);
  assert.equal(current[0].status, 'active');
});

test('signature section evidence remains available when that section SLA is disabled', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  f.row().gcp_requeststatus = 5;
  f.policy = null;
  f.evidence = { signature: { id: 'signature-row', contactId: 'owner', section: 'confirm', usable: true } };
  await f.run('signature', { section: 'confirm' });
  const evidence = f.document().events.at(-1).evidence;
  assert.equal(evidence.signatureSection, 'confirm');
  assert.equal(evidence.signatureId, 'signature-row');
  assert.equal(evidence.signatoryContactId, 'owner');
});

test('retrying a committed signature returns its authoritative saved ID without creating another row', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  f.row().gcp_requeststatus = 5;
  f.evidence = { signature: { id: 'signature-row', contactId: 'owner', section: 'prepare', usable: true } };
  await f.run('signature', { operationId: 'sign-retry', section: 'prepare' });
  const commits = f.commits.length;
  const result = await f.run('signature', { operationId: 'sign-retry', section: 'prepare' });
  assert.equal(result.signature?.id, 'signature-row');
  assert.equal(result.signature?.section, 'prepare');
  assert.equal(result.duplicate, true);
  assert.equal(f.commits.length, commits);
});

test('complete new submission starts one verifier stage with server identity/time and never rewrites owner/company', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  const doc = f.document();
  assert.equal(doc.steps.length, 1);
  assert.equal(doc.steps[0].stepKey, 'verifier_approval');
  assert.equal(doc.steps[0].startedAt, f.at);
  assert.equal(doc.events[0].actorContactId, 'owner');
  assert.equal(f.row()._gcp_requestorname_value, 'owner');
  assert.equal(f.row()._gcp_company_value, 'company');
  assert.equal(Object.hasOwn(f.commits[0].body, 'gcp_RequestorName@odata.bind'), false);
});

test('ticket status is saved Open when submission is finalized', async () => {
  const f = fixture();
  f.io.ticketStatusEnabled = true;

  await f.run('finalize_submission');

  assert.equal(f.commits[0].body.gcp_ticketstatus, 100000000);
  assert.equal(f.row().gcp_requeststatus, 1);
});

test('successful acknowledgement and endorsement save Closed in the same guarded parent write', async () => {
  for (const [category, pending, action, stage, letterField] of [
    [1, 9, 'acknowledgement', 10, 'gcp_acklettertextcontent'],
    [2, 11, 'endorsement', 12, 'gcp_endorselettertextcontent'],
  ]) {
    const f = fixture({ gcp_category: category, gcp_requeststatus: pending, gcp_ticketstatus: 100000000 });
    f.io.ticketStatusEnabled = true;
    await assert.rejects(f.run(action, { text: '  ' }), /required/);
    assert.equal(f.commits.length, 0);
    assert.equal(f.row().gcp_ticketstatus, 100000000);

    await f.run(action, { text: 'Final letter' });

    assert.equal(f.commits.length, 1);
    assert.equal(f.commits[0].etag, 'W/"1"');
    assert.equal(f.commits[0].body[letterField], 'Final letter');
    assert.equal(f.commits[0].body.gcp_requeststatus, stage);
    assert.equal(f.commits[0].body.gcp_ticketstatus, 100000001);
  }
});

test('verification outcomes and sites where ticket status is disabled do not write the new field', async () => {
  const verification = fixture();
  verification.io.ticketStatusEnabled = true;
  await verification.run('verify', { status: 0, comment: 'For record' });
  assert.equal(Object.hasOwn(verification.commits[0].body, 'gcp_ticketstatus'), false);

  const disabled = fixture({ gcp_requeststatus: 9 });
  await disabled.run('acknowledgement', { text: 'Final letter' });
  assert.equal(Object.hasOwn(disabled.commits[0].body, 'gcp_ticketstatus'), false);
});

test('incomplete associated writes, forbidden users, stale etags and forged server fields never commit', async () => {
  const f = fixture();
  f.associatedValid = false;
  await assert.rejects(f.run('finalize_submission'), /child/);
  f.associatedValid = true;
  f.deny = true;
  await assert.rejects(f.run('verify', { status: 2, comment: 'ok' }), /Forbidden/);
  f.deny = false;
  await assert.rejects(f.run('verify', { status: 2, comment: 'ok', ifMatch: 'W/"old"' }), /version|conflict/i);
  await assert.rejects(f.run('verify', { status: 2, comment: 'ok', at: '2000-01-01T00:00:00.000Z' }), /unsupported|field/i);
  assert.equal(f.commits.length, 0);
});

test('retry after clock and configuration change reconciles before recomputing deadlines, reused payload is rejected', async () => {
  const f = fixture();
  await f.run('finalize_submission', { operationId: 'retry' });
  const original = f.row().gcp_slatrackingjson;
  f.at = '2026-11-04T02:00:00.000Z';
  f.policy = null;
  f.calendars = {};
  const result = await f.run('finalize_submission', { operationId: 'retry', ifMatch: 'old' });
  assert.equal(result.duplicate, true);
  assert.equal(f.commits.length, 1);
  assert.equal(f.row().gcp_slatrackingjson, original);
  await assert.rejects(f.run('verify', { operationId: 'retry', status: 2, comment: 'new' }), /idempotency|reused/i);
});

test('booking disabled still starts reviewer only at successful booking; reschedule never resets reviewer', async () => {
  const f = fixture();
  f.policy = { ...policy, rules: policy.rules.map(rule => rule.stepKey === 'engagement_booking' ? { ...rule, enabled: false } : rule) };
  await f.run('finalize_submission');
  await f.run('verify', { status: 2, comment: 'Ready' });
  assert.equal(f.document().steps.filter(s => s.status === 'active').length, 0);
  await f.run('booking_created');
  const reviewer = f.document().steps.find(s => s.stepKey === 'reviewer_approval');
  assert.ok(reviewer);
  f.at = '2026-11-03T01:00:00.000Z';
  await f.run('booking_rescheduled');
  assert.equal(f.document().steps.find(s => s.instanceId === reviewer.instanceId).dueAt, reviewer.dueAt);
});

test('RS finalization preserves RS, repairs outcome and repeated save never resets active rereview', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  await f.run('verify', { status: 16, comment: 'Correct' });
  await f.run('resubmit');
  assert.equal(f.row().gcp_requeststatus, 16);
  assert.equal(f.row().gcp_outcome, 4);
  assert.equal(f.row().gcp_lastupdateddate, f.at);
  const rereview = f.document().steps.find(s => s.stepKey === 'reviewer_rereview');
  f.at = '2026-11-03T01:00:00.000Z';
  await f.run('resubmit');
  assert.equal(f.row().gcp_lastupdateddate, rereview.startedAt);
  assert.equal(f.document().steps.filter(s => s.stepKey === 'reviewer_rereview').length, 1);
});

test('review requires meaningful saved comments and derives canonical outcomes instead of client status', async () => {
  const f = fixture({ gcp_requeststatus: 3, gcp_reviewercomments: '{"version":1,"blocks":[{"type":"text","text":" "}]}' });
  await assert.rejects(f.run('review', { decisionCode: 1 }), /comment/i);
  const valid = fixture({ gcp_requeststatus: 3, gcp_category: 2, gcp_reviewercomments: 'Saved comment' });
  await valid.run('review', { decisionCode: 1 });
  assert.equal(valid.row().gcp_requeststatus, 5);
  assert.equal(valid.row().gcp_outcome, 3);
  assert.equal(valid.row().gcp_lastupdateddate, null);
  assert.equal(valid.row()['gcp_Reviewedby@odata.bind'], '/contacts(owner)');
});

test('parallel per-person signatures close only actual person/section and threshold closure cancels remaining clocks', async () => {
  const f = fixture();
  f.contacts.prepare_signature = [{ contactId: 'owner' }];
  f.contacts.confirm_signature = [{ contactId: 'owner' }, { contactId: 'other' }];
  await f.run('finalize_submission');
  await f.run('verify', { status: 2, comment: 'Ready' });
  await f.run('booking_created');
  // The real booking transaction supplies status R through existing synchronous workflow.
  f.row().gcp_requeststatus = 3;
  f.row().gcp_reviewercomments = 'Saved reviewer comments';
  await f.run('review', { decisionCode: 1 });
  assert.equal(f.document().steps.filter(s => ['prepare_signature', 'confirm_signature'].includes(s.stepKey)).length, 3);
  await assert.rejects(f.run('signature', { section: 'prepare', signUrl: 'preview' }), /signature|evidence/i);
  f.evidence = { signature: { id: 'signature-1', contactId: 'owner', section: 'confirm', usable: true, body: { gcp_signurl: 'verified' } } };
  await f.run('signature', { section: 'confirm', signUrl: 'verified' });
  assert.equal(f.document().steps.find(s => s.stepKey === 'confirm_signature' && s.responsibleContacts[0].contactId === 'owner').status, 'completed');
  assert.equal(f.document().steps.find(s => s.stepKey === 'prepare_signature').status, 'active');
  assert.equal(f.commits.at(-1).signature.id, 'signature-1');
  await assert.rejects(f.run('complete_review'), /threshold/i);
  f.evidence = { thresholdsMet: true };
  await f.run('complete_review');
  assert.equal(f.row().gcp_requeststatus, 6);
  const pending = f.document().steps.filter(s => s.cancellationReason === 'noLongerAvailable');
  assert.equal(pending.length, 2);
  assert.ok(f.document().steps.some(s => s.stepKey === 'hoc_acceptance' && s.status === 'active'));
});

test('legacy requests progress without backdated tracking and no published policy invents no deadlines', async () => {
  const legacy = fixture();
  await legacy.run('verify', { status: 2, comment: 'Ready' });
  assert.equal(legacy.row().gcp_slatrackingjson, undefined);
  const f = fixture();
  f.policy = null;
  await f.run('finalize_submission');
  assert.equal(f.document().steps.length, 0);
  assert.equal(f.document().events.length, 1);
});

test('unavailable historical calendar allows closure while unavailable calendar for enabled new clock rejects explicitly', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  f.policy = null;
  f.calendars = {};
  await f.run('verify', { status: 0, comment: 'Done' });
  assert.equal(f.document().steps[0].status, 'completed');
  assert.match(f.document().steps[0].metricsUnavailableReason, /calendar/i);
  const next = fixture();
  next.calendars = {};
  await assert.rejects(next.run('finalize_submission'), /calendar/i);
  assert.equal(next.commits.length, 0);
});

test('verifier respects current New without closing its clock and the canonical matter-specific route restrictions', async () => {
  const current = fixture();
  await current.run('finalize_submission');
  const due = current.document().steps[0].dueAt;
  await current.run('verify', { status: 1, comment: 'Still checking' });
  assert.equal(current.document().steps[0].status, 'active');
  assert.equal(current.document().steps[0].dueAt, due);
  for (const matter of [1, 5, 10, 11, 13, 14]) {
    const f = fixture({ gcp_mattertype: matter });
    await assert.rejects(f.run('verify', { status: 2, comment: 'Ready' }), /matter/);
  }
  for (const matter of [10, 11, 13, 14]) {
    const f = fixture({ gcp_mattertype: matter });
    await f.run('finalize_submission');
    await f.run('verify', { status: 9, comment: 'Direct acknowledgement' });
    assert.ok(f.document().steps.some(s => s.stepKey === 'acknowledgement'));
    assert.equal(f.document().steps.some(s => s.stepKey === 'reviewer_approval'), false);
  }
  const cpr = fixture({ gcp_mattertype: 12 });
  await assert.rejects(cpr.run('verify', { status: 16, comment: 'Correction' }), /matter/);
});

test('review decision mapping covers every code, both categories and Others outcomes', async () => {
  for (const [category, matter, decisionCode, status, outcome] of [
    [1, 2, 1, 5, 2], [2, 2, 1, 5, 3], [1, 13, 1, 5, 1], [2, 9, 1, 5, 1],
    [1, 2, 2, 16, 4], [2, 2, 3, 17, 6], [1, 2, 3, 17, 5],
    [1, 2, 4, 18, 7], [2, 2, 5, 19, 8],
  ]) {
    const f = fixture({ gcp_requeststatus: 3, gcp_category: category, gcp_mattertype: matter, gcp_reviewercomments: 'Saved' });
    await f.run('review', { decisionCode });
    assert.equal(f.row().gcp_requeststatus, status);
    assert.equal(f.row().gcp_outcome, outcome);
  }
  const premature = fixture({ gcp_requeststatus: 16, gcp_outcome: 4, gcp_reviewercomments: 'Saved' });
  await assert.rejects(premature.run('review', { decisionCode: 1 }), /finalized/);
});

test('acceptance requires saved HOC final evidence and routes letters by channel including legacy status', async () => {
  for (const category of [1, 2]) {
    const f = fixture({ gcp_requeststatus: 6, gcp_category: category });
    await assert.rejects(f.run('acceptance', { code: '1a' }), /signature/);
    f.evidence = { hocSigned: true };
    await f.run('acceptance', { code: '2' });
    assert.equal(f.row().gcp_requeststatus, category === 1 ? 9 : 11);
    assert.equal(f.row().gcp_reviewconclusioncode2, true);
    const action = category === 1 ? 'acknowledgement' : 'endorsement';
    await f.run(action, { text: 'Final letter' });
    assert.equal(f.row().gcp_requeststatus, category === 1 ? 10 : 12);
    const legacy = fixture({ gcp_requeststatus: 8, gcp_category: category });
    await legacy.run(action, { text: 'Legacy letter' });
    assert.equal(legacy.row().gcp_requeststatus, category === 1 ? 10 : 12);
  }
  const wrong = fixture({ gcp_requeststatus: 9, gcp_category: 2 });
  await assert.rejects(wrong.run('acknowledgement', { text: 'Wrong channel' }), /category/);
});

test('signature evidence cannot complete another person or section and HOC image alone never accepts', async () => {
  for (const signature of [
    { id: 'wrong-person', contactId: 'other', section: 'prepare', usable: true },
    { id: 'wrong-section', contactId: 'owner', section: 'confirm', usable: true },
    { id: 'no-image', contactId: 'owner', section: 'prepare', usable: false },
  ]) {
    const f = fixture({ gcp_requeststatus: 5 });
    f.evidence = { signature };
    await assert.rejects(f.run('signature', { section: 'prepare', signUrl: 'preview' }), /evidence/);
    assert.equal(f.commits.length, 0);
  }
  const hoc = fixture({ gcp_requeststatus: 6 });
  hoc.evidence = { signature: { id: 'hoc', contactId: 'owner', section: 'hoc', usable: true, body: { gcp_signurl: 'actual' } } };
  await hoc.run('signature', { section: 'hoc', signUrl: 'actual' });
  assert.equal(hoc.row().gcp_requeststatus, 6);
});

test('revoked authorization denies even idempotent replay; failed conditional transaction exposes conflict without success', async () => {
  const f = fixture();
  await f.run('finalize_submission', { operationId: 'saved' });
  f.deny = true;
  await assert.rejects(f.run('finalize_submission', { operationId: 'saved' }), /Forbidden/);
  assert.equal(f.commits.length, 1);
  f.deny = false;
  const original = f.row().gcp_slatrackingjson;
  f.io.commit = async () => { throw new Error('412 request changed'); };
  await assert.rejects(f.run('verify', { status: 2, comment: 'Ready' }), /412/);
  assert.equal(f.row().gcp_requeststatus, 1);
  assert.equal(f.row().gcp_slatrackingjson, original);
});

test('booking prepare is pure until external atomic commit and empty assignments persist an explicit diagnostic', async () => {
  const f = fixture();
  await f.run('finalize_submission');
  await f.run('verify', { status: 2, comment: 'Ready' });
  f.contacts.reviewer_approval = [];
  const request = await f.io.readRequest('request');
  const { prepareWorkflowChange } = await service();
  const prepared = await prepareWorkflowChange(request, 'booking_created', { operationId: 'booking-atomic' }, identity, f.io);
  assert.equal(f.row().gcp_requeststatus, 2);
  assert.equal(f.document().steps.find(s => s.stepKey === 'engagement_booking').status, 'active');
  assert.equal(prepared.document.steps.find(s => s.stepKey === 'engagement_booking').status, 'completed');
  assert.equal(prepared.document.events.at(-1).evidence['assignmentUnavailable:reviewer_approval'], true);
  assert.equal(prepared.document.steps.some(s => s.stepKey === 'reviewer_approval'), false);
  assert.equal(prepared.document.events.at(-1).evidence['workflowClosed:engagement_booking'], true);
});

test('every configured matter stops all SLA action clocks at verifier FR without reviewer or signature notices', async t => {
  const { bookingChoices } = await import('../dist/generated/bookingChoices.js');
  const { prepareLifecycleNotifications } = await import('../dist/src/sla/lifecycleNotifications.js');
  for (const matter of bookingChoices.matterChoices) {
    await t.test(matter.code + ' (' + matter.value + ')', async () => {
      const f = fixture({ gcp_mattertype: matter.value, gcp_category: matter.channel === 'gcp' ? 1 : 2 });
      await f.run('finalize_submission');
      await f.run('verify', { status: 0, comment: 'Finalized at verification' });
      const doc = f.document();
      assert.deepEqual(doc.steps.map(step => [step.stepKey, step.status]), [['verifier_approval', 'completed']]);
      const notified = await prepareLifecycleNotifications(doc, f.row(), f.io.resolveContacts);
      assert.deepEqual(notified.notifications.map(notice => notice.audience), ['requester']);
      assert.equal(notified.notifications[0].actionStepKey, undefined);
      assert.match(notified.notifications[0].payload.slaInstruction, /No further action/);
    });
  }
});

test('all engagement matters create clocks only as each real action opens and end at GCPC endorsement', async t => {
  const { bookingChoices } = await import('../dist/generated/bookingChoices.js');
  for (const matter of bookingChoices.matterChoices.filter(item => [2, 3, 4, 6, 7, 8, 9].includes(item.value))) {
    await t.test(matter.code, async () => {
      const f = fixture({ gcp_mattertype: matter.value, gcp_category: 2 });
      const active = () => f.document().steps.filter(step => step.status === 'active').map(step => step.stepKey).sort();
      await f.run('finalize_submission');
      assert.deepEqual(active(), ['verifier_approval']);
      await f.run('verify', { status: 2, comment: 'Ready for engagement' });
      assert.deepEqual(active(), ['engagement_booking']);
      await f.run('booking_created');
      f.row().gcp_requeststatus = 3; // Existing booking transaction sets R.
      assert.deepEqual(active(), ['reviewer_approval']);
      f.row().gcp_reviewercomments = 'Saved reviewer comment';
      await f.run('review', { decisionCode: 1 });
      assert.deepEqual(active(), ['confirm_signature', 'prepare_signature']);
      f.evidence = { thresholdsMet: true };
      await f.run('complete_review');
      assert.deepEqual(active(), ['hoc_acceptance']);
      f.evidence = { hocSigned: true };
      await f.run('acceptance', { code: '1a' });
      assert.deepEqual(active(), ['endorsement']);
      await f.run('endorsement', { text: 'Approved letter' });
      assert.deepEqual(active(), []);
      assert.equal(f.document().steps.some(step => step.stepKey === 'acknowledgement'), false);
    });
  }
});

test('all direct acknowledgement matters skip booking, review, signatures and HOC on their direct route', async t => {
  for (const matter of [10, 11, 13, 14]) {
    await t.test(String(matter), async () => {
      const f = fixture({ gcp_mattertype: matter, gcp_category: 1 });
      await f.run('finalize_submission');
      await f.run('verify', { status: 9, comment: 'Direct acknowledgement' });
      assert.deepEqual(f.document().steps.map(step => step.stepKey), ['verifier_approval', 'acknowledgement']);
      await f.run('acknowledgement', { text: 'Acknowledged' });
      assert.equal(f.document().steps.some(step => step.status === 'active'), false);
    });
  }
});

test('CAA existing correction route is explicitly Reviewer re-review, never a booking deadline', async () => {
  const f = fixture({ gcp_mattertype: 5, gcp_category: 2 });
  await f.run('finalize_submission');
  await f.run('verify', { status: 16, comment: 'Correction required' });
  assert.deepEqual(f.document().steps.filter(step => step.status === 'active').map(step => step.stepKey), ['requester_resubmission']);
  await f.run('resubmit');
  assert.deepEqual(f.document().steps.filter(step => step.status === 'active').map(step => step.stepKey), ['reviewer_rereview']);
  assert.equal(f.document().steps.some(step => step.stepKey === 'engagement_booking'), false);
});
