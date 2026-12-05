import test from 'node:test';
import assert from 'node:assert/strict';

const load = () => import('../dist/src/sla/lifecycleNotifications.js');
const event = (type = 'finalize_submission', operationId = 'event-1') => ({ operationId, type, at: '2026-11-02T00:00:00.000Z', actorContactId: 'actor', payloadFingerprint: 'verified-fixture', startedInstanceIds: [] });
const rule = key => ({ stepKey: key, enabled: true, duration: { amount: 8, unit: 'hours', basis: 'business' }, reminder: { enabled: true, hoursBeforeDue: 2 }, breachEmail: true });
const step = (key, id = 'step-1', contactId = 'verifier') => ({ instanceId: id, stepKey: key, cycle: 1, assignmentGeneration: 'a1', responsibleContacts: [{ contactId }], policyVersion: 'p1', calendarVersion: 'c1', rule: rule(key), status: 'active', startedAt: '2026-11-02T00:00:00.000Z', dueAt: '2026-11-03T08:00:00.000Z', reminderAt: '2026-11-03T06:00:00.000Z', deadlineRevision: 1, deadlineRevisions: [] });
const document = (type = 'finalize_submission', steps = [step('verifier_approval')]) => ({ schemaVersion: 1, revision: 1, requestId: 'request-1', siteId: 'site-1', enrolledAt: '2026-11-02T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z', steps, events: [{ ...event(type), startedInstanceIds: steps.map(s => s.instanceId) }], notifications: [] });
const resolver = async key => [{ contactId: key === 'requester_resubmission' || key === 'engagement_booking' ? 'requester' : key.startsWith('reviewer') ? 'reviewer' : key === 'prepare_signature' ? 'prepared' : key === 'confirm_signature' ? 'confirmed' : 'verifier', email: `${key}@example.test` }];

function store(initial, row = { gcp_requeststatus: 1 }) {
  let doc = structuredClone(initial);
  let revision = 1;
  const sends = [];
  const io = {
    expectedSiteId: 'site-1', now: () => '2026-11-02T01:00:00.000Z',
    read: async () => ({ etag: `W/"${revision}"`, document: structuredClone(doc), row: structuredClone(row) }),
    write: async (_id, etag, next) => {
      if (etag !== `W/"${revision}"`) throw Object.assign(new Error('conflict'), { status: 412 });
      doc = structuredClone(next); revision++;
    },
    resolveContacts: async () => { throw new Error('reminder resolver should not receive lifecycle notices'); },
    send: async () => { throw new Error('reminder sender should not receive lifecycle notices'); },
    resolveLifecycleContacts: async notice => (await load()).resolveLifecycleNotificationContacts(notice, doc, row, resolver),
    sendLifecycle: async (notice, contact) => {
      assert.equal(doc.notifications.find(n => n.id === notice.id).status, 'leased');
      sends.push({ audience: notice.audience, contactId: contact.contactId, eventKey: notice.eventKey, payload: notice.payload });
    },
  };
  return { io, sends, get: () => structuredClone(doc), mutate: f => { f(doc); revision++; } };
}

test('submission lifecycle intents join parent JSON and freeze the matching verifier deadline', async () => {
  const { prepareLifecycleNotifications } = await load();
  const original = document();
  const prepared = await prepareLifecycleNotifications(original, { gcp_requeststatus: 1 }, resolver);
  assert.equal(original.notifications.length, 0);
  const verifier = prepared.notifications.find(n => n.audience === 'verifier');
  assert.equal(verifier.kind, 'lifecycle');
  assert.equal(verifier.eventId, 'event-1');
  assert.equal(verifier.dueAt, '2026-11-03T08:00:00.000Z');
  assert.match(verifier.payload.slaInstruction, /verif/i);
  assert.match(verifier.payload.slaDueAt, /MYT/);
  const repeated = await prepareLifecycleNotifications(prepared, { gcp_requeststatus: 1 }, resolver);
  assert.equal(repeated.notifications.length, prepared.notifications.length);
});

test('Ready verification targets requester booking; reviewers first receive booking event with their own deadline', async () => {
  const { prepareLifecycleNotifications } = await load();
  const ready = await prepareLifecycleNotifications(document('verify', [step('engagement_booking', 'booking', 'requester')]), { gcp_requeststatus: 2 }, resolver);
  assert.deepEqual(ready.notifications.map(n => n.audience), ['requester']);
  assert.equal(ready.notifications[0].actionStepKey, 'engagement_booking');
  assert.match(ready.notifications[0].payload.slaInstruction, /book/i);
  const booked = await prepareLifecycleNotifications(document('booking_created', [step('reviewer_approval', 'review', 'reviewer')]), { gcp_requeststatus: 3 }, resolver);
  assert.deepEqual(booked.notifications.map(n => [n.eventKey, n.audience, n.contactId]), [['engagement_booked', 'reviewer', 'reviewer']]);
});

test('review Code 1 targets actual Prepared and Confirmed roster; Code 2 targets requester correction', async () => {
  const { prepareLifecycleNotifications } = await load();
  const signed = await prepareLifecycleNotifications(document('review', [step('prepare_signature', 'prepare', 'prepared'), step('confirm_signature', 'confirm', 'confirmed')]), { gcp_requeststatus: 5, gcp_decisioncode: 1 }, resolver);
  assert.deepEqual(signed.notifications.filter(n => n.audience === 'working_gcpc').map(n => n.contactId).sort(), ['confirmed', 'prepared']);
  const returned = await prepareLifecycleNotifications(document('review', [step('requester_resubmission', 'correct', 'requester')]), { gcp_requeststatus: 16, gcp_decisioncode: 2 }, resolver);
  assert.deepEqual(returned.notifications.map(n => n.audience), ['requester']);
  assert.match(returned.notifications[0].payload.slaInstruction, /correct|resubmit/i);
});

test('committed lifecycle dispatch enforces actual actor and event and repeated callbacks cannot duplicate email', async () => {
  const { prepareLifecycleNotifications, dispatchCommittedLifecycleEvent } = await load();
  const prepared = await prepareLifecycleNotifications(document(), { gcp_requeststatus: 1 }, resolver);
  const state = store(prepared);
  await assert.rejects(dispatchCommittedLifecycleEvent('request-1', 'request_reviewed', 'actor', state.io));
  await assert.rejects(dispatchCommittedLifecycleEvent('request-1', 'request_submitted', 'someone-else', state.io));
  assert.equal(state.sends.length, 0);
  await Promise.all(Array.from({ length: 4 }, () => dispatchCommittedLifecycleEvent('request-1', 'request_submitted', 'actor', state.io)));
  assert.equal(state.sends.length, prepared.notifications.length);
  assert.ok(state.get().notifications.every(n => n.status === 'accepted'));
});

test('current removed contacts and completed target actions suppress lifecycle email; reminder evaluator ignores it', async () => {
  const { prepareLifecycleNotifications, processLifecycleNotifications } = await load();
  const { processRequestNotifications } = await import('../dist/src/sla/notificationOutbox.js');
  const prepared = await prepareLifecycleNotifications(document(), { gcp_requeststatus: 1 }, resolver);
  const state = store(prepared);
  await processRequestNotifications('request-1', state.io);
  assert.ok(state.get().notifications.every(n => n.status === 'pending'));
  state.io.resolveLifecycleContacts = async () => [];
  await processLifecycleNotifications('request-1', state.io);
  assert.equal(state.sends.length, 0);
  assert.ok(state.get().notifications.every(n => n.status === 'suppressed'));
});

test('lifecycle transport acceptance survives concurrent workflow changes and unknown failure never resends', async () => {
  const { prepareLifecycleNotifications, processLifecycleNotifications } = await load();
  const prepared = await prepareLifecycleNotifications(document(), { gcp_requeststatus: 1 }, resolver);
  const state = store(prepared);
  let calls = 0;
  state.io.sendLifecycle = async notice => {
    calls++;
    if (notice.audience === 'requester') throw Object.assign(new Error('private transport details'), { statusCode: 503 });
    state.mutate(doc => { doc.events.push(event('signature', 'concurrent-event')); });
  };
  await processLifecycleNotifications('request-1', state.io);
  await processLifecycleNotifications('request-1', state.io);
  assert.equal(calls, prepared.notifications.length);
  assert.equal(state.get().notifications.find(n => n.audience === 'requester').status, 'unknown');
  assert.equal(state.get().notifications.find(n => n.audience === 'verifier').status, 'accepted');
  assert.equal(state.get().events.at(-1).operationId, 'concurrent-event');
});

test('HTTP notification callback rejects fabricated events and wrong actors on enrolled requests', async () => {
  const { prepareLifecycleNotifications } = await load();
  const { createSendNotificationHandler } = await import('../dist/src/functions/sendNotificationEmail.js');
  const prepared = await prepareLifecycleNotifications(document(), { gcp_requeststatus: 1 }, resolver);
  const requestId = '11111111-1111-4111-8111-111111111111';
  prepared.requestId = requestId;
  const state = store(prepared);
  const context = { error: () => {}, log: () => {}, warn: () => {} };
  let actor = 'actor';
  const handler = createSendNotificationHandler({ authenticate: async () => ({ contactId: actor, portalBaseUrl: 'https://dev.example.test' }), runForPortal: async (_portal, operation) => operation(), isSlaEnabled: () => true, lifecycleIo: () => state.io });
  const request = eventKey => ({ headers: new Headers(), json: async () => ({ recordId: requestId, eventKey }) });
  assert.equal((await handler(request('request_reviewed'), context)).status, 403);
  actor = 'intruder';
  assert.equal((await handler(request('request_submitted'), context)).status, 403);
  assert.equal(state.sends.length, 0);
  actor = 'actor';
  assert.equal((await handler(request('request_submitted'), context)).status, 202);
  assert.equal((await handler(request('request_submitted'), context)).status, 202);
  assert.equal(state.sends.length, prepared.notifications.length);
});

test('existing template rendering gets the frozen deadline and custom wording survives', async () => {
  const { prepareLifecycleNotifications, sendLifecycleNotification } = await load();
  const { renderEmailHtml } = await import('../dist/src/email/renderTemplate.js');
  const prepared = await prepareLifecycleNotifications(document(), { gcp_requeststatus: 1 }, resolver);
  const notice = prepared.notifications.find(n => n.audience === 'verifier');
  // The later clock may be recalculated, but this committed intent still carries its original deadline.
  prepared.steps[0].dueAt = '2026-11-06T08:00:00.000Z';
  let rendered = '';
  await sendLifecycleNotification(notice, { contactId: 'verifier', email: 'verifier@example.test' }, prepared, 'https://dev.example.test', {
    templates: async () => [{ recipientRole: 'verifier', subject: 'Custom subject', blocks: [{ type: 'paragraph', text: 'Custom wording. {{slaInstruction}}' }, { type: 'fields', rows: [{ label: 'Due', value: '{{slaDueAt}}' }] }] }],
    requestData: async () => ({ data: { requestName: 'Approved fixture' }, requesterEmail: '' }),
    send: async input => { rendered = renderEmailHtml(input.blocks, input.data); },
  });
  assert.match(rendered, /Custom wording/);
  assert.match(rendered, /3 November 2026/);
  assert.doesNotMatch(rendered, /6 November 2026/);
});

test('recipient lookup outage persists an unresolved audience then recovers without repeating other recipients', async () => {
  const { prepareLifecycleNotifications, processLifecycleNotifications } = await load();
  const prepared = await prepareLifecycleNotifications(document(), { gcp_requeststatus: 1 }, async key => {
    if (key === 'verifier_approval') throw new Error('temporary recipient lookup outage');
    return resolver(key);
  });
  assert.equal(prepared.notifications.find(n => n.audience === 'verifier').payload.lifecycleRecipientsPending, 'true');
  const state = store(prepared);
  await processLifecycleNotifications('request-1', state.io);
  await processLifecycleNotifications('request-1', state.io);
  assert.deepEqual(state.sends.map(n => [n.audience, n.contactId]).sort(), [['requester', 'requester'], ['verifier', 'verifier']]);
  assert.ok(state.get().notifications.some(n => n.suppressionReason === 'audience_resolved'));
});

test('deadline sender uses responsible templates with exact step snapshot instead of a role broadcast', async () => {
  const { sendSlaDeadlineNotification } = await import('../dist/src/sla/notificationRuntime.js');
  const s = step('verifier_approval');
  const doc = document();
  const notice = { id: 'reminder-1', kind: 'reminder', instanceId: s.instanceId, deadlineRevision: 1, dueAt: s.dueAt, contactId: 'verifier', status: 'leased', attempts: 1, createdAt: doc.enrolledAt };
  let message;
  await sendSlaDeadlineNotification(notice, s, { contactId: 'verifier', email: 'single@example.test' }, doc, 'https://dev.example.test', {
    templates: async key => { assert.equal(key, 'sla_reminder'); return []; },
    requestData: async () => ({ data: { requestName: 'Fixture' }, requesterEmail: 'owner@example.test' }),
    send: async input => { message = input; },
  });
  assert.equal(message.recipient, 'single@example.test');
  assert.match(message.data.slaInstruction, /Verify/);
  assert.equal(message.data.slaDueAtIso, '2026-11-03T08:00:00.000Z');
});

test('request page continuation cannot leave the scoped Dataverse request collection', async () => {
  const { slaRequestPagePath } = await import('../dist/src/sla/notificationRuntime.js');
  const base = 'https://dev.crm.example.test/api/data/v9.2/';
  assert.equal(slaRequestPagePath(`${base}gcp_requests?$skiptoken=abc`, base), 'gcp_requests?$skiptoken=abc');
  for (const invalid of ['https://other.crm.example.test/api/data/v9.2/gcp_requests?$skiptoken=abc', `${base}contacts?$skiptoken=abc`, `${base}gcp_requests(11111111-1111-4111-8111-111111111111)`, `${base}gcp_requests#fragment`]) assert.throws(() => slaRequestPagePath(invalid, base));
});

test('production runtime narrows signature notices to that instance person while shared verifier uses current pool', async () => {
  const { createSlaNotificationRuntime } = await import('../dist/src/sla/notificationRuntime.js');
  const previous = process.env.SLA_ENABLED_PORTALS;
  process.env.SLA_ENABLED_PORTALS = 'https://dev.example.test';
  try {
    const state = store(document());
    const runtime = createSlaNotificationRuntime('https://dev.example.test', { siteId: () => 'site-1', dataverseOrg: () => 'https://dev.crm.example.test', lifecycleIo: state.io, resolveContacts: async () => [{ contactId: 'a' }, { contactId: 'b' }] });
    assert.deepEqual(await runtime.io.resolveContacts(step('confirm_signature', 'person-a', 'a'), 'request-1'), [{ contactId: 'a' }]);
    assert.deepEqual(await runtime.io.resolveContacts(step('verifier_approval'), 'request-1'), [{ contactId: 'a' }, { contactId: 'b' }]);
  } finally {
    if (previous === undefined) delete process.env.SLA_ENABLED_PORTALS;
    else process.env.SLA_ENABLED_PORTALS = previous;
  }
});

test('production request enumeration uses server paging without excluding terminal requests or a total top limit', async () => {
  const { createSlaNotificationRuntime } = await import('../dist/src/sla/notificationRuntime.js');
  const previous = process.env.SLA_ENABLED_PORTALS;
  process.env.SLA_ENABLED_PORTALS = 'https://dev.example.test';
  try {
    const state = store(document());
    const paths = [];
    const runtime = createSlaNotificationRuntime('https://dev.example.test', {
      siteId: () => 'site-1', dataverseOrg: () => 'https://dev.crm.example.test', lifecycleIo: state.io,
      apiBase: () => 'https://dev.crm.example.test/api/data/v9.2/',
      get: async (path, headers) => {
        paths.push(path);
        assert.equal(headers.Prefer, 'odata.maxpagesize=1');
        const id = paths.length === 1 ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';
        return { value: [{ gcp_requestid: id, gcp_slatrackingjson: JSON.stringify({ ...document(), requestId: id }) }, { gcp_requestid: '33333333-3333-4333-8333-333333333333', gcp_slatrackingjson: JSON.stringify({ ...document(), siteId: 'another-site' }) }], ...(paths.length === 1 ? { '@odata.nextLink': 'https://dev.crm.example.test/api/data/v9.2/gcp_requests?$skiptoken=next' } : {}) };
      },
    });
    const first = await runtime.listRequestIds(undefined, 1);
    const next = await runtime.listRequestIds(first.nextCursor, 1);
    assert.deepEqual([...first.requestIds, ...next.requestIds], ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']);
    assert.match(paths[0], /gcp_slatrackingjson ne null/);
    assert.doesNotMatch(paths[0], /\$top|gcp_requeststatus/);
    assert.equal(paths[1], 'gcp_requests?$skiptoken=next');
  } finally {
    if (previous === undefined) delete process.env.SLA_ENABLED_PORTALS;
    else process.env.SLA_ENABLED_PORTALS = previous;
  }
});

test('timer enters each explicit portal context and continues another site after an isolated site failure', async () => {
  const { runSlaSweep } = await import('../dist/src/functions/slaSweep.js');
  const sites = [{ siteId: 'site-1', portalBaseUrl: 'https://first.example.test', dataverseUrl: 'https://first.crm.example.test' }, { siteId: 'site-2', portalBaseUrl: 'https://second.example.test', dataverseUrl: 'https://second.crm.example.test' }];
  const entered = [];
  let activePortal;
  const logs = [];
  const result = await runSlaSweep({ log: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) }, {
    sites: () => sites,
    runForPortal: async (portal, operation) => { entered.push(portal); activePortal = portal; return operation(); },
    runtime: portal => {
      assert.equal(portal, activePortal);
      if (portal === sites[0].portalBaseUrl) throw new Error('private@example.test');
      return { io: store(document()).io, listRequestIds: async () => ({ requestIds: ['request-1'] }), getCheckpoint: async () => ({ etag: null, document: { schemaVersion: 1, siteId: 'site-2', cursor: null, processedRequestIds: [], updatedAt: '2026-11-02T00:00:00.000Z' } }), saveCheckpoint: async () => 'W/"1"', processRequest: async () => ({ created: 0, accepted: 1, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 }) };
    },
  });
  assert.deepEqual(entered, sites.map(site => site.portalBaseUrl));
  assert.equal(result[0].sitesFailed, 1);
  assert.equal(result[1].processed, 1);
  assert.equal(result[1].notifications.accepted, 1);
  assert.equal(JSON.stringify(logs).includes('private@example.test'), false);
});

test('production checkpoint creates one Draft control row, uses actual ETags, and refuses corrupt or foreign cursors', async () => {
  const { createSlaNotificationRuntime } = await import('../dist/src/sla/notificationRuntime.js');
  const previous = process.env.SLA_ENABLED_PORTALS;
  process.env.SLA_ENABLED_PORTALS = 'https://dev.example.test';
  const siteId = '44444444-4444-4444-8444-444444444444';
  let row;
  let version = 0;
  const writes = [];
  try {
    const state = store({ ...document(), siteId });
    state.io.expectedSiteId = siteId;
    const runtime = createSlaNotificationRuntime('https://dev.example.test', {
      siteId: () => siteId, dataverseOrg: () => 'https://dev.crm.example.test', lifecycleIo: state.io,
      apiBase: () => 'https://dev.crm.example.test/api/data/v9.2/',
      get: async path => {
        if (path.startsWith('EntityDefinitions')) return { EntitySetName: 'gcp_slaconfigurations', PrimaryIdAttribute: 'gcp_slaconfigurationid', IsOptimisticConcurrencyEnabled: true };
        if (!row) throw Object.assign(new Error('not found'), { status: 404 });
        return structuredClone(row);
      },
      transact: async operations => {
        const op = operations[0];
        if ((!row && op.headers['If-None-Match'] !== '*') || (row && op.headers['If-Match'] !== row['@odata.etag'])) throw Object.assign(new Error('conflict'), { status: 412 });
        writes.push(structuredClone(op));
        version++;
        row = { ...op.body, gcp_slaconfigurationid: op.path.match(/\(([^)]+)\)/)[1], '@odata.etag': `W/"${version}"` };
      },
    });
    const missing = await runtime.getCheckpoint();
    assert.equal(missing.etag, null);
    const checkpointDocument = { ...missing.document, cursor: 'https://dev.crm.example.test/api/data/v9.2/gcp_requests?$skiptoken=next' };
    const firstEtag = await runtime.saveCheckpoint(null, checkpointDocument);
    assert.equal(firstEtag, 'W/"1"');
    assert.equal(row.gcp_configurationtype, 'sweep-checkpoint');
    assert.equal(row.gcp_scopekey, `sweep:${siteId}`);
    assert.equal(row.gcp_publicationstatus, 'Draft');
    await assert.rejects(runtime.saveCheckpoint(null, checkpointDocument));
    await assert.rejects(runtime.saveCheckpoint(firstEtag, { ...checkpointDocument, cursor: 'https://other.crm.example.test/api/data/v9.2/gcp_requests' }));
    assert.equal(writes.length, 1);
    row.gcp_configurationjson = '{corrupt';
    await assert.rejects(runtime.getCheckpoint());
    assert.equal(writes.length, 1);
  } finally {
    if (previous === undefined) delete process.env.SLA_ENABLED_PORTALS;
    else process.env.SLA_ENABLED_PORTALS = previous;
  }
});

test('a person in both signing sections receives only their still-pending initial action after one section completes', async () => {
  const { prepareLifecycleNotifications, sendLifecycleNotification } = await load();
  const prepared = await prepareLifecycleNotifications(document('review', [step('prepare_signature', 'prepare', 'same-person'), step('confirm_signature', 'confirm', 'same-person')]), { gcp_requeststatus: 5, gcp_decisioncode: 1 }, async key => key.includes('signature') ? [{ contactId: 'same-person', email: 'same@example.test' }] : resolver(key));
  const notice = prepared.notifications.find(n => n.audience === 'working_gcpc');
  assert.match(notice.instanceId, /^event:/);
  prepared.steps[0].status = 'completed';
  let instruction;
  await sendLifecycleNotification(notice, { contactId: 'same-person', email: 'same@example.test' }, prepared, 'https://dev.example.test', {
    templates: async () => [], requestData: async () => ({ data: {}, requesterEmail: '' }), send: async input => { instruction = input.data.slaInstruction; },
  });
  assert.match(instruction, /Confirmed/);
  assert.doesNotMatch(instruction, /Prepared/);
});
