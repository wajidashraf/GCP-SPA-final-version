import assert from 'node:assert/strict';
import { test } from 'node:test';

const configuration = await import('../dist/src/sla/configurationStore.js');
const { DataverseError } = await import('../dist/src/dataverse/dataverseClient.js');
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const SITE = id(1), OTHER_SITE = id(2), CONTACT = id(3);
const identity = { siteId: SITE, contactId: CONTACT };
const NOW = Date.parse('2026-11-02T00:00:00Z');
const calendar = () => ({ schemaVersion: 1, siteId: SITE, version: 'ignored',
  timeZone: 'Asia/Kuala_Lumpur', coverageStart: '2026-01-01', coverageEnd: '2027-12-31',
  holidays: [], weekendDays: [0, 6], approved: true });
const policy = calendarVersion => ({ schemaVersion: 1, siteId: SITE, version: 'ignored',
  category: null, matter: null, calendarVersion, rules: [{ stepKey: 'verifier_approval',
    enabled: true, duration: { amount: 1, unit: 'days', basis: 'business' },
    reminder: { enabled: true, hoursBeforeDue: 2 }, breachEmail: true }] });

function fixture() {
  const records = new Map();
  const state = { admin: true, reads: 0, writes: 0, beforeCommit: undefined, counter: 10 };
  const io = {
    isAdmin: async () => state.admin,
    list: async () => { state.reads++; return structuredClone([...records.values()].map(row => ({ ...row, id: row.gcp_slaconfigurationid }))); },
    recordPath: async key => `configuration_records(${key})`,
    now: () => NOW, newId: () => id(++state.counter), ensureConcurrency: async () => {},
    transact: async operations => {
      state.writes++;
      await state.beforeCommit?.();
      const staged = new Map(structuredClone([...records]));
      for (const operation of operations) {
        const key = operation.path.match(/\(([^)]+)\)/)[1];
        const current = staged.get(key);
        if (operation.headers['If-None-Match'] === '*' ? !!current :
          current?.['@odata.etag'] !== operation.headers['If-Match']) {
          throw new DataverseError('Concurrent configuration write', 412);
        }
        staged.set(key, { ...current, ...operation.body, gcp_slaconfigurationid: key,
          '@odata.etag': `W/"${++state.counter}"` });
      }
      records.clear(); for (const [key, value] of staged) records.set(key, value);
    },
  };
  return { records, state, io, store: configuration.createConfigurationStore(io) };
}
const save = (store, document, configurationType = 'holidays', extra = {}) =>
  store.write({ action: 'save-draft', name: 'Configuration', configurationType, document, ...extra }, identity);
const publish = (store, record) => store.write({ action: 'publish', id: record.id,
  expectedVersion: record.etag, name: record.name, configurationType: record.configurationType,
  document: record.document }, identity);
const only = result => result.records[0];

test('configuration denies non-admin reads and writes before configuration IO', async () => {
  const f = fixture(); f.state.admin = false;
  await assert.rejects(f.store.read(identity), error => error.status === 403);
  await assert.rejects(save(f.store, calendar()), error => error.status === 403);
  assert.equal(f.state.reads, 0); assert.equal(f.state.writes, 0);
});

test('drafts receive server identity and cannot cross the pinned site', async () => {
  const f = fixture();
  await assert.rejects(save(f.store, { ...calendar(), siteId: OTHER_SITE }), error => error.status === 400);
  const record = only(await save(f.store, calendar()));
  assert.equal(record.status, 'Draft'); assert.equal(record.document.version, record.id);
  assert.equal(record.document.siteId, SITE); assert.equal(record.version, 1);
  assert.equal((await f.store.read(identity)).records.length, 1);
});

test('draft update needs its actual ETag and published revisions remain immutable', async () => {
  const f = fixture(); let record = only(await save(f.store, calendar()));
  await assert.rejects(save(f.store, calendar(), 'holidays', { id: record.id }), error => error.status === 400);
  await assert.rejects(save(f.store, calendar(), 'holidays', { id: record.id, expectedVersion: 'W/"stale"' }), error => error.status === 409);
  record = only(await publish(f.store, record));
  assert.equal(record.status, 'Published'); assert.equal(record.publishedOn, '2026-11-02T00:00:00.000Z');
  await assert.rejects(save(f.store, calendar(), 'holidays', { id: record.id, expectedVersion: record.etag }), error => error.status === 409);
});

test('published timestamps tolerate equivalent Dataverse UTC serialization', async () => {
  const f = fixture();
  const published = only(await publish(f.store, only(await save(f.store, calendar()))));
  f.records.get(published.id).gcp_publishedon = '2026-11-02T00:00:00Z';
  const record = only(await f.store.read(identity));
  assert.equal(Date.parse(record.publishedOn), NOW);
});

test('published timestamps tolerate Dataverse truncation to seconds without accepting another second', async () => {
  const f = fixture();
  f.io.now = () => NOW + 699;
  const published = only(await publish(f.store, only(await save(f.store, calendar()))));
  f.records.get(published.id).gcp_publishedon = '2026-11-02T00:00:00Z';
  assert.equal(only(await f.store.read(identity)).publishedOn, '2026-11-02T00:00:00.000Z');
  f.records.get(published.id).gcp_publishedon = '2026-11-02T00:00:01Z';
  await assert.rejects(f.store.read(identity), error => error.status === 503);
});

test('publication requires approved calendar with explicit coverage and valid policy budgets', async () => {
  const f = fixture();
  const draft = only(await save(f.store, { ...calendar(), approved: false }));
  await assert.rejects(publish(f.store, draft), error => error.status === 400);
  const incomplete = only(await save(f.store, { siteId: SITE }));
  await assert.rejects(publish(f.store, incomplete), error => error.status === 400);
  const invalid = only(await save(f.store, policy(id(999)), 'policy'));
  await assert.rejects(publish(f.store, invalid), error => error.status === 400);
  assert.equal([...f.records.values()].filter(r => r.gcp_publicationstatus === 'Published').length, 0);
});

test('published policy scopes use existing canonical category and matter choices', async () => {
  const f = fixture();
  const c = only(await publish(f.store, only(await save(f.store, calendar()))));
  for (const invalidScope of [{ category: 999 }, { matter: 999 }]) {
    const draft = only(await save(f.store, { ...policy(c.id), ...invalidScope }, 'policy'));
    await assert.rejects(publish(f.store, draft), error => error.status === 400);
  }
  const valid = only(await save(f.store, { ...policy(c.id), category: 2, matter: 1 }, 'policy'));
  assert.equal(only(await publish(f.store, valid)).status, 'Published');
});

test('publication head selects only the latest revision and old calendar snapshots remain loadable', async () => {
  const f = fixture();
  const first = only(await publish(f.store, only(await save(f.store, calendar()))));
  const p1 = only(await publish(f.store, only(await save(f.store, policy(first.id), 'policy'))));
  const second = only(await publish(f.store, only(await save(f.store, { ...calendar(), holidays: [{ date: '2026-12-25', name: 'Christmas' }] }))));
  const p2 = only(await publish(f.store, only(await save(f.store, policy(second.id), 'policy'))));
  assert.equal(p2.version, 2); assert.equal(second.version, 2);
  const active = await configuration.loadPublishedSlaConfiguration(SITE, 0, 1, f.io);
  assert.equal(active.policy.version, p2.id); assert.equal(active.calendar.version, second.id);
  const historical = await configuration.loadSlaCalendarVersions(SITE, [first.id, second.id], f.io);
  assert.equal(historical.get(first.id).holidays.length, 0);
  assert.equal(historical.get(second.id).holidays.length, 1);
  assert.equal((await f.store.read(identity)).records.length, 4);
  assert.equal(p1.status, 'Published');
});

test('two first publications race on one deterministic head and the loser stays Draft', async () => {
  const f = fixture();
  const a = only(await save(f.store, calendar())); const b = only(await save(f.store, calendar()));
  let entered = 0; let release;
  const barrier = new Promise(resolve => { release = resolve; });
  f.state.beforeCommit = async () => { if (++entered === 2) release(); await barrier; };
  const results = await Promise.allSettled([publish(f.store, a), publish(f.store, b)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected'); assert.equal(rejected.reason.status, 409);
  assert.equal([...f.records.values()].filter(r => r.gcp_configurationtype === 'publication-head').length, 1);
  assert.equal([...f.records.values()].filter(r => r.gcp_configurationtype === 'holidays' && r.gcp_publicationstatus === 'Published').length, 1);
  assert.equal([...f.records.values()].filter(r => r.gcp_publicationstatus === 'Draft').length, 1);
});

test('runtime fails closed on duplicate heads, corrupt scope, or missing calendar versions', async () => {
  const f = fixture();
  const c = only(await publish(f.store, only(await save(f.store, calendar()))));
  await assert.rejects(configuration.loadSlaCalendarVersions(SITE, [id(999)], f.io), error => error.status === 503);
  const head = [...f.records.values()].find(r => r.gcp_configurationtype === 'publication-head');
  f.records.set(id(999), { ...head, gcp_slaconfigurationid: id(999) });
  await assert.rejects(configuration.loadPublishedSlaConfiguration(SITE, 0, 1, f.io), error => error.status === 503);
  f.records.delete(id(999));
  f.records.get(c.id).gcp_scopekey = 'corrupted';
  await assert.rejects(configuration.loadSlaCalendarVersions(SITE, [c.id], f.io), error => error.status === 503);
});

test('orphan publication and missing head targets block admin edits and runtime resolution', async () => {
  for (const removeHead of [true, false]) {
    const f = fixture();
    const record = only(await publish(f.store, only(await save(f.store, calendar()))));
    if (removeHead) {
      for (const [key, row] of f.records) if (row.gcp_configurationtype === 'publication-head') f.records.delete(key);
    } else f.records.delete(record.id);
    await assert.rejects(f.store.read(identity), error => error.status === 503);
    await assert.rejects(save(f.store, calendar()), error => error.status === 503);
    await assert.rejects(configuration.loadPublishedSlaConfiguration(SITE, null, null, f.io), error => error.status === 503);
  }
});

test('concurrent publication replacing an existing head preserves exactly one active revision', async () => {
  const f = fixture();
  await publish(f.store, only(await save(f.store, calendar())));
  const a = only(await save(f.store, calendar())); const b = only(await save(f.store, calendar()));
  let entered = 0; let release; const barrier = new Promise(resolve => { release = resolve; });
  f.state.beforeCommit = async () => { if (++entered === 2) release(); await barrier; };
  const results = await Promise.allSettled([publish(f.store, a), publish(f.store, b)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const head = JSON.parse([...f.records.values()].find(r => r.gcp_configurationtype === 'publication-head').gcp_configurationjson);
  assert.equal(head.lastVersion, 2);
  assert.equal(f.records.get(head.activeId).gcp_publicationstatus, 'Published');
  assert.equal([...f.records.values()].filter(r => r.gcp_publicationstatus === 'Draft').length, 1);
});

test('runtime rejects duplicate numeric publication revisions within the same scope', async () => {
  const f = fixture();
  const original = only(await publish(f.store, only(await save(f.store, calendar()))));
  const duplicate = structuredClone(f.records.get(original.id));
  const envelope = JSON.parse(duplicate.gcp_configurationjson); envelope.document.version = id(999);
  duplicate.gcp_configurationjson = JSON.stringify(envelope); duplicate.gcp_slaconfigurationid = id(999);
  f.records.set(id(999), duplicate);
  await assert.rejects(configuration.loadPublishedSlaConfiguration(SITE, null, null, f.io), error => error.status === 503);
});

test('configuration pagination rejects a different origin, collection, or repeated page', async () => {
  const base = 'https://dev.crm.dynamics.com/api/data/v9.2/';
  const first = 'configuration_records?$select=gcp_name';
  const pages = new Map([[first, { value: [{ gcp_name: 'One' }], '@odata.nextLink': `${base}configuration_records?$skiptoken=2` }],
    ['configuration_records?$skiptoken=2', { value: [{ gcp_name: 'Two' }] }]]);
  const get = async path => pages.get(path);
  assert.equal((await configuration.readConfigurationCollection(first, get, base)).length, 2);
  for (const next of ['https://evil.example/api/data/v9.2/configuration_records', `${base}contacts`, `${base}${first}`]) {
    pages.set(first, { value: [], '@odata.nextLink': next });
    await assert.rejects(configuration.readConfigurationCollection(first, get, base), error => error.status === 503);
  }
});

test('Dataverse adapter rejects malformed metadata and requires boolean optimistic concurrency', async () => {
  let index = 0;
  for (const metadata of [
    { IsOptimisticConcurrencyEnabled: true },
    { EntitySetName: 'gcp_slaconfigurations', PrimaryIdAttribute: 'gcp_slaconfigurationid', IsOptimisticConcurrencyEnabled: 'false' },
    { EntitySetName: 'gcp_slaconfigurations', PrimaryIdAttribute: 'gcp_slaconfigurationid', IsOptimisticConcurrencyEnabled: false },
  ]) {
    const io = configuration.createConfigurationIo({ get: async () => metadata,
      apiBase: () => `https://metadata${++index}.crm.dynamics.com/api/data/v9.2/` });
    await assert.rejects(io.ensureConcurrency(), error => error.status === 503);
  }
  const io = configuration.createConfigurationIo({ get: async () => ({ EntitySetName: 'gcp_slaconfigurations',
    PrimaryIdAttribute: 'gcp_slaconfigurationid', IsOptimisticConcurrencyEnabled: true }),
  apiBase: () => 'https://validmetadata.crm.dynamics.com/api/data/v9.2/' });
  await io.ensureConcurrency();
  assert.equal(await io.recordPath(id(10)), `gcp_slaconfigurations(${id(10)})`);
});

test('HTTP handler validates issuer mapping and pins portal context before role or configuration reads', async () => {
  const { createSlaConfigurationHandler } = await import('../dist/src/sla/configurationHandler.js');
  const f = fixture(); const events = []; let inside = false;
  const dependencies = {
    authenticate: async authorization => { assert.equal(authorization, 'Bearer portal'); events.push('authenticate'); return { contactId: CONTACT, portalBaseUrl: 'https://portal.example' }; },
    assertMapping: portal => { assert.equal(portal, 'https://portal.example'); events.push('mapping'); },
    runForPortal: async (portal, callback) => { events.push('pin'); inside = true; try { return await callback(); } finally { inside = false; } },
    getIdentity: () => { assert.equal(inside, true); return identity; },
    createIo: () => { assert.equal(inside, true); return f.io; },
  };
  const handler = createSlaConfigurationHandler(dependencies);
  const request = { method: 'GET', headers: new Headers({ authorization: 'Bearer portal' }) };
  const response = await handler(request, { error() { assert.fail('Unexpected handler failure'); } });
  assert.equal(response.status, 200); assert.equal(response.jsonBody.siteId, SITE);
  assert.deepEqual(events, ['authenticate', 'mapping', 'pin']);
  const written = await handler({ ...request, method: 'POST', json: async () => ({ action: 'save-draft', name: 'Calendar', configurationType: 'holidays', document: calendar() }) }, { error() {} });
  assert.equal(written.status, 200); assert.equal(written.jsonBody.record.status, 'Draft');
  f.state.admin = false; f.state.reads = 0;
  assert.equal((await handler(request, { error() {} })).status, 403); assert.equal(f.state.reads, 0);
  dependencies.assertMapping = () => { throw new configuration.SlaConfigurationError('Unmapped portal', 503); };
  assert.equal((await createSlaConfigurationHandler(dependencies)(request, { error() {} })).status, 503);
  assert.equal(f.state.reads, 0);
});

test('configuration adapter rejects an inactive contact before trusting its retained admin role', async () => {
  let roles = 0;
  let statecode = 1;
  const io = configuration.createConfigurationIo({ get: async () => ({ contactid: CONTACT, statecode }),
    isAdmin: async () => { roles++; return true; } });
  assert.equal(await io.isAdmin(CONTACT), false);
  assert.equal(roles, 0);
  statecode = 0;
  assert.equal(await io.isAdmin(CONTACT), true);
  assert.equal(roles, 1);
});
