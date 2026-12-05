import test from 'node:test';
import assert from 'node:assert/strict';

const load = () => import('../dist/src/sla/notificationOutbox.js');
const copy = value => structuredClone(value);
const step = (overrides = {}) => ({ instanceId: 'verifier-1', stepKey: 'verifier_approval', cycle: 1, assignmentGeneration: 'a1', responsibleContacts: [{ contactId: 'old', email: 'old@example.test' }], policyVersion: 'p1', calendarVersion: 'c1', rule: { stepKey: 'verifier_approval', enabled: true, duration: { amount: 8, unit: 'hours', basis: 'business' }, reminder: { enabled: true, hoursBeforeDue: 2 }, breachEmail: true }, status: 'active', startedAt: '2026-11-02T00:00:00.000Z', dueAt: '2026-11-02T08:00:00.000Z', reminderAt: '2026-11-02T06:00:00.000Z', deadlineRevision: 1, deadlineRevisions: [], ...overrides });
const document = (steps = [step()]) => ({ schemaVersion: 1, revision: 1, requestId: 'request-1', siteId: 'site-1', enrolledAt: '2026-11-02T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z', steps, events: [], notifications: [] });

test('breach history persists even when reminder and breach emails are disabled', async () => {
  const { processRequestNotifications } = await load();
  const item = step(); item.rule.reminder.enabled = false; item.rule.breachEmail = false;
  item.deadlineRevisions = [{ revision: 1, dueAt: item.dueAt }];
  const state = store(document([item]), []);
  state.advance('2026-11-02T08:00:00.001Z');
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.get().steps[0].everBreached, true);
  assert.equal(state.get().steps[0].breachedAt, '2026-11-02T08:00:00.001Z');
  assert.equal(state.get().steps[0].deadlineRevisions[0].wasBreached, true);
  assert.equal(state.accepted.length, 0);
  const writes = state.writes.length;
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.writes.length, writes);
});

// This store exercises actual compare-and-swap state transitions and concurrent workers.
function store(initial = document(), contacts = [{ contactId: 'current', email: 'current@example.test' }]) {
  let doc = copy(initial);
  let version = 1;
  let now = '2026-11-02T07:00:00.000Z';
  const accepted = [];
  const writes = [];
  const io = {
    expectedSiteId: 'site-1',
    now: () => now,
    read: async () => ({ etag: `W/"${version}"`, document: copy(doc) }),
    write: async (_id, etag, next) => {
      if (etag !== `W/"${version}"`) throw Object.assign(new Error('conflict'), { statusCode: 412 });
      version++;
      doc = copy(next);
      writes.push(copy(doc));
    },
    resolveContacts: async () => copy(contacts),
    send: async (notice, currentStep, contact) => {
      assert.equal(doc.notifications.find(n => n.id === notice.id)?.status, 'leased');
      assert.equal(currentStep.status, 'active');
      accepted.push({ id: notice.id, contactId: contact.contactId, kind: notice.kind });
    },
  };
  return { io, accepted, writes, get: () => copy(doc), set: value => { doc = copy(value); version++; }, advance: value => { now = value; } };
}

test('current contacts receive one durable reminder across repeat evaluations rather than saved snapshots', async () => {
  const { processRequestNotifications } = await load();
  const state = store();
  await processRequestNotifications('request-1', state.io);
  await processRequestNotifications('request-1', state.io);
  assert.deepEqual(state.accepted.map(n => [n.contactId, n.kind]), [['current', 'reminder']]);
  assert.equal(state.get().notifications[0].status, 'accepted');
  assert.equal(state.get().notifications[0].attempts, 1);
  assert.ok(state.writes.some(doc => doc.notifications[0]?.status === 'pending'));
});

test('overlapping monitors cannot dispatch the same reminder twice', async () => {
  const { processRequestNotifications } = await load();
  const state = store();
  await Promise.all(Array.from({ length: 5 }, () => processRequestNotifications('request-1', state.io)));
  assert.equal(state.accepted.length, 1);
  assert.equal(state.get().notifications.length, 1);
});

test('missing reminder window creates breach only and preserves distinct per-person signature deadlines', async () => {
  const { processRequestNotifications } = await load();
  const state = store(document([step({ instanceId: 'signed', status: 'completed' }), step({ instanceId: 'pending', stepKey: 'confirm_signature' })]));
  state.advance('2026-11-02T08:00:00.001Z');
  await processRequestNotifications('request-1', state.io);
  assert.deepEqual(state.accepted.map(n => n.kind), ['breach']);
  assert.equal(state.get().notifications[0].instanceId, 'pending');
});

test('removed contact and workflow completion between claim and send suppress delivery', async () => {
  const { processRequestNotifications } = await load();
  for (const change of ['remove', 'complete', 'revise', 'cancel']) {
    const state = store();
    let resolves = 0;
    state.io.resolveContacts = async () => {
      resolves++;
      if (resolves > 1) {
        if (change === 'remove') return [];
        const doc = state.get();
        if (change === 'revise') doc.steps[0].deadlineRevision++;
        else doc.steps[0].status = change === 'cancel' ? 'cancelled' : 'completed';
        state.set(doc);
      }
      return [{ contactId: 'current', email: 'current@example.test' }];
    };
    await processRequestNotifications('request-1', state.io);
    assert.equal(state.accepted.length, 0, change);
    assert.equal(state.get().notifications[0].status, 'suppressed', change);
  }
});

test('expired lease becomes unknown without resending and accepted persistence failure never retries Graph', async () => {
  const { processRequestNotifications } = await load();
  const state = store();
  let failPersistence = true;
  const write = state.io.write;
  state.io.write = async (id, etag, doc) => {
    if (failPersistence && doc.notifications.some(n => n.status === 'accepted' || n.status === 'unknown')) throw new Error('storage unavailable');
    return write(id, etag, doc);
  };
  await assert.rejects(processRequestNotifications('request-1', state.io));
  assert.equal(state.accepted.length, 1);
  failPersistence = false;
  state.advance('2026-11-02T07:10:00.000Z');
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.accepted.length, 1);
  assert.equal(state.get().notifications[0].status, 'unknown');
});

test('429 retries are bounded and deferred; ambiguous 5xx becomes unknown', async () => {
  const { processRequestNotifications, SlaNotificationSendError } = await load();
  const state = store();
  let sends = 0;
  state.io.send = async () => { sends++; throw new SlaNotificationSendError('rate_limited', { certainty: 'rejected', statusCode: 429, retryAfterSeconds: 60 }); };
  for (let attempt = 0; attempt < 8; attempt++) {
    state.advance(`2026-11-02T07:${String(attempt * 5).padStart(2, '0')}:00.000Z`);
    await processRequestNotifications('request-1', state.io);
  }
  assert.equal(sends, 5);
  assert.equal(state.get().notifications[0].status, 'failed');
  const ambiguous = store();
  ambiguous.io.send = async () => { throw Object.assign(new Error('sensitive@example.test'), { statusCode: 503 }); };
  await processRequestNotifications('request-1', ambiguous.io);
  assert.equal(ambiguous.get().notifications[0].status, 'unknown');
  assert.equal(JSON.stringify(ambiguous.get()).includes('sensitive@example.test'), false);
});

test('completion concurrent with Graph acceptance is preserved by fresh ETag merge', async () => {
  const { processRequestNotifications } = await load();
  const state = store();
  const send = state.io.send;
  state.io.send = async (...args) => {
    await send(...args);
    const doc = state.get();
    doc.steps[0].status = 'completed';
    doc.events.push({ operationId: 'completed-concurrently', type: 'verified', at: state.io.now(), payloadFingerprint: 'fixture', startedInstanceIds: [] });
    state.set(doc);
  };
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.get().steps[0].status, 'completed');
  assert.equal(state.get().events[0].operationId, 'completed-concurrently');
  assert.equal(state.get().notifications[0].status, 'accepted');
});

test('workflow completion immediately after intent creation suppresses the pending notice in the same evaluation', async () => {
  const { processRequestNotifications } = await load();
  const state = store();
  const write = state.io.write;
  state.io.write = async (...args) => {
    await write(...args);
    const doc = state.get();
    if (doc.notifications[0]?.status === 'pending') {
      doc.steps[0].status = 'completed';
      state.set(doc);
    }
  };
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.accepted.length, 0);
  assert.equal(state.get().notifications[0].status, 'suppressed');
});

test('an explicitly uncertain transport outcome cannot be retried even if its status is 429', async () => {
  const { processRequestNotifications, SlaNotificationSendError } = await load();
  const state = store();
  state.io.send = async () => { throw new SlaNotificationSendError('uncertain', { certainty: 'unknown', statusCode: 429 }); };
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.get().notifications[0].status, 'unknown');
});

test('unavailable assignment source never broadcasts saved contacts or creates an intent', async () => {
  const { processRequestNotifications } = await load();
  const state = store();
  state.io.resolveContacts = async () => { throw new Error('assignment source unavailable'); };
  await processRequestNotifications('request-1', state.io);
  assert.deepEqual(state.accepted, []);
  assert.deepEqual(state.get().notifications, []);
});

test('current shared-stage contacts each receive one notice without duplicating the shared stage', async () => {
  const { processRequestNotifications } = await load();
  const state = store(document(), [{ contactId: 'a' }, { contactId: 'b' }, { contactId: 'A' }]);
  await processRequestNotifications('request-1', state.io);
  assert.deepEqual(state.accepted.map(n => n.contactId).sort(), ['A', 'b']);
  assert.equal(state.get().steps.length, 1);
  assert.equal(state.get().notifications.length, 2);
});

test('a missed pending reminder is suppressed while breach receives its own idempotent delivery', async () => {
  const { processRequestNotifications, SlaNotificationSendError } = await load();
  const state = store();
  state.io.send = async () => { throw new SlaNotificationSendError('rate_limited', { certainty: 'rejected', statusCode: 429 }); };
  await processRequestNotifications('request-1', state.io);
  assert.equal(state.get().notifications[0].status, 'pending');
  state.advance('2026-11-02T08:01:00.000Z');
  state.io.send = async notice => state.accepted.push({ kind: notice.kind });
  await processRequestNotifications('request-1', state.io);
  await processRequestNotifications('request-1', state.io);
  assert.deepEqual(state.accepted, [{ kind: 'breach' }]);
  assert.deepEqual(state.get().notifications.map(n => n.status), ['suppressed', 'accepted']);
});

test('retry waits until Retry-After and exact due boundary is still eligible for reminder', async () => {
  const { processRequestNotifications, SlaNotificationSendError } = await load();
  const state = store();
  let sends = 0;
  state.io.send = async () => { sends++; throw new SlaNotificationSendError('rate_limited', { certainty: 'rejected', statusCode: 429, retryAfterSeconds: 3600 }); };
  await processRequestNotifications('request-1', state.io);
  state.advance('2026-11-02T07:59:59.999Z');
  await processRequestNotifications('request-1', state.io);
  assert.equal(sends, 1);
  state.advance('2026-11-02T08:00:00.000Z');
  await processRequestNotifications('request-1', state.io);
  assert.equal(sends, 2);
  assert.equal(state.get().notifications.length, 1);
  assert.equal(state.get().notifications[0].kind, 'reminder');
});

test('monitor sweeps explicit site pages including terminal work with bounded concurrency and isolation', async () => {
  const { runSlaMonitor } = await import('../dist/src/sla/slaMonitor.js');
  const states = new Map([['a', store()], ['b', store(document([step({ status: 'completed' })]))], ['c', store()]]);
  for (const [id, state] of states) state.set({ ...state.get(), requestId: id });
  const visited = [];
  let active = 0;
  let maximum = 0;
  const result = await runSlaMonitor([{ siteId: 'site-1' }], {
    forSite: () => ({ ...states.get('a').io, read: async id => {
      active++; maximum = Math.max(active, maximum);
      await new Promise(resolve => setTimeout(resolve, 2));
      visited.push(id); active--;
      return states.get(id).io.read(id);
    }, write: (id, ...args) => states.get(id).io.write(id, ...args), send: (notice, s, contact, doc) => states.get(doc.requestId).io.send(notice, s, contact, doc) }),
    listRequestIds: async (_site, cursor) => cursor ? { requestIds: ['c'] } : { requestIds: ['a', 'b'], nextCursor: 'page-2' },
  }, { concurrency: 2, pageSize: 2 });
  assert.equal(result.processed, 3);
  assert.equal(result.failed, 0);
  assert.ok(maximum <= 2);
  assert.ok(visited.includes('a') && visited.includes('b') && visited.includes('c'));
});

test('monitor stops scheduling requests when the wall-clock budget is exhausted and reports lag', async () => {
  const { runSlaMonitor } = await import('../dist/src/sla/slaMonitor.js');
  const state = store();
  const result = await runSlaMonitor([{ siteId: 'site-1' }], {
    forSite: () => state.io,
    listRequestIds: async () => ({ requestIds: Array.from({ length: 10 }, (_, i) => `request-${i}`) }),
    processRequest: async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 };
    },
  }, { concurrency: 1, maxDurationMs: 10 });
  assert.ok(result.processed < 10);
  assert.equal(result.truncatedSites, 1);
});

test('durable checkpoint restarts after a completed page and resets only after the full cycle', async () => {
  const { runSlaMonitor } = await import('../dist/src/sla/slaMonitor.js');
  const state = store();
  let checkpoint = { etag: null, document: { schemaVersion: 1, siteId: 'site-1', cursor: null, processedRequestIds: [], updatedAt: state.io.now() } };
  const processed = [];
  const io = {
    forSite: () => state.io,
    getCheckpoint: async () => structuredClone(checkpoint),
    saveCheckpoint: async (_site, etag, document) => { assert.equal(etag, checkpoint.etag); const next = `W/"${Number(checkpoint.etag?.match(/\d+/)?.[0] ?? 0) + 1}"`; checkpoint = { etag: next, document: structuredClone(document) }; return next; },
    listRequestIds: async (_site, cursor) => cursor ? { requestIds: ['second'] } : { requestIds: ['first'], nextCursor: 'page-2' },
    processRequest: async id => { processed.push(id); return { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 }; },
  };
  await runSlaMonitor([{ siteId: 'site-1' }], io, { maxPagesPerSite: 1 });
  assert.equal(checkpoint.document.cursor, 'page-2');
  await runSlaMonitor([{ siteId: 'site-1' }], io, { maxPagesPerSite: 1 });
  assert.deepEqual(processed, ['first', 'second']);
  assert.equal(checkpoint.document.cursor, null);
});

test('a midpage restart skips processed IDs and retains the current page until every request is attempted', async () => {
  const { runSlaMonitor } = await import('../dist/src/sla/slaMonitor.js');
  const state = store();
  let checkpoint = { etag: null, document: { schemaVersion: 1, siteId: 'site-1', cursor: null, processedRequestIds: [], updatedAt: state.io.now() } };
  const processed = [];
  const io = {
    forSite: () => state.io,
    getCheckpoint: async () => structuredClone(checkpoint),
    saveCheckpoint: async (_site, etag, document) => { assert.equal(etag, checkpoint.etag); checkpoint = { etag: `W/"${processed.length}"`, document: structuredClone(document) }; return checkpoint.etag; },
    listRequestIds: async () => ({ requestIds: ['a', 'b', 'c'] }),
    processRequest: async id => { processed.push(id); await new Promise(resolve => setTimeout(resolve, 25)); return { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 }; },
  };
  for (let i = 0; i < 3; i++) await runSlaMonitor([{ siteId: 'site-1' }], io, { concurrency: 1, maxDurationMs: 10 });
  assert.deepEqual(processed, ['a', 'b', 'c']);
  assert.equal(checkpoint.document.cursor, null);
  assert.deepEqual(checkpoint.document.processedRequestIds, []);
});

test('a failing request advances the sweep page and retries only on the next full cycle', async () => {
  const { runSlaMonitor } = await import('../dist/src/sla/slaMonitor.js');
  const state = store();
  let checkpoint = { etag: null, document: { schemaVersion: 1, siteId: 'site-1', cursor: null, processedRequestIds: [], updatedAt: state.io.now() } };
  const attempted = [];
  const io = {
    forSite: () => state.io,
    getCheckpoint: async () => structuredClone(checkpoint),
    saveCheckpoint: async (_site, _etag, document) => { checkpoint = { etag: 'W/"saved"', document: structuredClone(document) }; return checkpoint.etag; },
    listRequestIds: async (_site, cursor) => cursor ? { requestIds: ['later'] } : { requestIds: ['broken', 'healthy'], nextCursor: 'page-2' },
    processRequest: async id => {
      attempted.push(id);
      if (id === 'broken') throw new Error('Persistent request failure');
      return { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 };
    },
  };
  const first = await runSlaMonitor([{ siteId: 'site-1' }], io, { concurrency: 1, maxPagesPerSite: 1 });
  assert.equal(first.failed, 1);
  assert.equal(first.processed, 1);
  assert.equal(checkpoint.document.cursor, 'page-2');
  await runSlaMonitor([{ siteId: 'site-1' }], io, { maxPagesPerSite: 1 });
  assert.deepEqual(attempted, ['broken', 'healthy', 'later']);
  assert.equal(checkpoint.document.cursor, null);
  await runSlaMonitor([{ siteId: 'site-1' }], io, { concurrency: 1, maxPagesPerSite: 1 });
  assert.deepEqual(attempted, ['broken', 'healthy', 'later', 'broken', 'healthy']);
});

test('a partial-page restart skips a failed attempt until the next full sweep cycle', async () => {
  const { runSlaMonitor } = await import('../dist/src/sla/slaMonitor.js');
  const state = store();
  let checkpoint = { etag: null, document: { schemaVersion: 1, siteId: 'site-1', cursor: null, processedRequestIds: [], updatedAt: state.io.now() } };
  const attempted = [];
  const io = {
    forSite: () => state.io,
    getCheckpoint: async () => structuredClone(checkpoint),
    saveCheckpoint: async (_site, _etag, document) => { checkpoint = { etag: 'W/"saved"', document: structuredClone(document) }; return checkpoint.etag; },
    listRequestIds: async () => ({ requestIds: ['broken', 'healthy'] }),
    processRequest: async id => {
      attempted.push(id);
      if (id === 'broken') { await new Promise(resolve => setTimeout(resolve, 25)); throw new Error('Persistent request failure'); }
      return { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 };
    },
  };
  const first = await runSlaMonitor([{ siteId: 'site-1' }], io, { concurrency: 1, maxDurationMs: 10 });
  assert.equal(first.failed, 1);
  assert.deepEqual(checkpoint.document.processedRequestIds, ['broken']);
  await runSlaMonitor([{ siteId: 'site-1' }], io);
  assert.deepEqual(attempted, ['broken', 'healthy']);
  assert.deepEqual(checkpoint.document.processedRequestIds, []);
});
