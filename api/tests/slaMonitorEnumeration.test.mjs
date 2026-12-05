import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlaNotificationRuntime } from '../dist/src/sla/notificationRuntime.js';
import { runSlaMonitor } from '../dist/src/sla/slaMonitor.js';

const SITE = 'site-1';
const BROKEN = '11111111-1111-4111-8111-111111111111';
const HEALTHY = '22222222-2222-4222-8222-222222222222';
const LATER = '33333333-3333-4333-8333-333333333333';
const FOREIGN = '44444444-4444-4444-8444-444444444444';
const AT = '2026-11-06T04:00:00.000Z';
const NEXT = 'https://dev.crm.example.test/api/data/v9.2/gcp_requests?$skiptoken=next';
const document = (requestId, siteId = SITE) => ({ schemaVersion: 1, revision: 1, requestId, siteId,
  enrolledAt: AT, updatedAt: AT, steps: [], events: [], notifications: [] });

test('corrupt tracking fails per request while healthy pages advance and the next full cycle retries it', async () => {
  const previous = process.env.SLA_ENABLED_PORTALS;
  process.env.SLA_ENABLED_PORTALS = 'https://dev.example.test';
  try {
    const rows = new Map([[BROKEN, '{invalid-json'], [HEALTHY, JSON.stringify(document(HEALTHY))],
      [LATER, JSON.stringify(document(LATER))], [FOREIGN, JSON.stringify(document(FOREIGN, 'other-site'))]]);
    const reads = [];
    let writes = 0;
    const runtime = createSlaNotificationRuntime('https://dev.example.test', {
      siteId: () => SITE, dataverseOrg: () => 'https://dev.crm.example.test',
      apiBase: () => 'https://dev.crm.example.test/api/data/v9.2/',
      get: async path => ({ value: (path.includes('$skiptoken=next') ? [LATER] : [BROKEN, HEALTHY, FOREIGN])
        .map(id => ({ gcp_requestid: id, gcp_slatrackingjson: rows.get(id) })),
        ...(!path.includes('$skiptoken=next') ? { '@odata.nextLink': NEXT } : {}) }),
      lifecycleIo: {
        expectedSiteId: SITE, now: () => AT,
        read: async id => {
          reads.push(id);
          const parsed = JSON.parse(rows.get(id));
          return { etag: 'W/"1"', document: parsed, row: { gcp_requeststatus: 0 } };
        },
        write: async () => { writes++; throw new Error('No request should be mutated by this read-only sweep'); },
        resolveLifecycleContacts: async () => [],
        sendLifecycle: async () => { throw new Error('No lifecycle mail expected'); },
      },
      resolveContacts: async () => [],
    });
    let checkpoint = { etag: null, document: { schemaVersion: 1, siteId: SITE, cursor: null, processedRequestIds: [], updatedAt: AT } };
    const io = {
      forSite: () => runtime.io,
      listRequestIds: (_site, cursor, size) => runtime.listRequestIds(cursor, size),
      processRequest: id => runtime.processRequest(id),
      getCheckpoint: async () => structuredClone(checkpoint),
      saveCheckpoint: async (_site, _etag, next) => {
        checkpoint = { etag: 'W/"saved"', document: structuredClone(next) };
        return checkpoint.etag;
      },
    };
    const first = await runSlaMonitor([{ siteId: SITE }], io, { concurrency: 1, maxPagesPerSite: 1 });
    assert.equal(first.sitesFailed, 0);
    assert.equal(first.failed, 1);
    assert.equal(first.processed, 1);
    assert.equal(first.truncatedSites, 1);
    assert.equal(checkpoint.document.cursor, NEXT);
    assert.deepEqual(checkpoint.document.processedRequestIds, []);
    assert.equal(reads.includes(FOREIGN), false);
    const brokenReads = reads.filter(id => id === BROKEN).length;
    assert.ok(brokenReads > 0);

    const second = await runSlaMonitor([{ siteId: SITE }], io, { concurrency: 1 });
    assert.equal(second.processed, 1);
    assert.equal(second.failed, 0);
    assert.equal(checkpoint.document.cursor, null);
    assert.equal(reads.filter(id => id === BROKEN).length, brokenReads);
    assert.ok(reads.includes(LATER));

    const third = await runSlaMonitor([{ siteId: SITE }], io, { concurrency: 1 });
    assert.equal(third.sitesFailed, 0);
    assert.equal(third.failed, 1);
    assert.equal(third.processed, 2);
    assert.ok(reads.filter(id => id === BROKEN).length > brokenReads);
    assert.equal(reads.includes(FOREIGN), false);
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(third).includes('invalid-json'), false);

    rows.set(BROKEN, JSON.stringify(document(BROKEN)));
    const recovered = await runSlaMonitor([{ siteId: SITE }], io, { concurrency: 1 });
    assert.equal(recovered.failed, 0);
    assert.equal(recovered.sitesFailed, 0);
    assert.equal(recovered.processed, 3);
  } finally {
    if (previous === undefined) delete process.env.SLA_ENABLED_PORTALS;
    else process.env.SLA_ENABLED_PORTALS = previous;
  }
});

test('enumeration retains malformed tracking for fail-closed per-request validation and rejects invalid GUIDs', async () => {
  const previous = process.env.SLA_ENABLED_PORTALS;
  process.env.SLA_ENABLED_PORTALS = 'https://dev.example.test';
  try {
    let row = { gcp_requestid: BROKEN, gcp_slatrackingjson: '{}' };
    const runtime = createSlaNotificationRuntime('https://dev.example.test', {
      siteId: () => SITE, dataverseOrg: () => 'https://dev.crm.example.test',
      lifecycleIo: { expectedSiteId: SITE },
      get: async () => ({ value: [row] }),
    });
    for (const raw of ['{}', 'null', '[]', 42, JSON.stringify(document(BROKEN, '')),
      JSON.stringify(document(BROKEN, '   ')), JSON.stringify({ ...document(HEALTHY), requestId: HEALTHY }),
      JSON.stringify({ ...document(BROKEN), schemaVersion: 2 })]) {
      row = { gcp_requestid: BROKEN, gcp_slatrackingjson: raw };
      assert.deepEqual((await runtime.listRequestIds()).requestIds, [BROKEN]);
    }
    row = { gcp_requestid: 'not-a-guid', gcp_slatrackingjson: '{invalid-json' };
    await assert.rejects(runtime.listRequestIds(), /request ID/i);
  } finally {
    if (previous === undefined) delete process.env.SLA_ENABLED_PORTALS;
    else process.env.SLA_ENABLED_PORTALS = previous;
  }
});
