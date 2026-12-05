import test from 'node:test';
import assert from 'node:assert/strict';

const requestId = '00000000-0000-0000-0000-000000000001';
const context = { identity: { contactId: 'owner', siteId: 'site', dataverseUrl: 'https://dev.example' }, request: { gcp_requestid: requestId, '@odata.etag': 'W/"1"' }, action: 'create', operationId: 'book-1', engagementId: 'engagement', selectedSlotId: 'slot' };
const operations = [{ method: 'PATCH', path: `gcp_requests(${requestId})`, headers: { 'If-Match': 'W/"1"' }, body: { gcp_requeststatus: 3 } }, { method: 'PATCH', path: 'gcp_engagementses(engagement)', headers: { 'If-None-Match': '*' }, body: {} }];
const at = '2026-11-02T01:00:00Z';
function fixture() {
  const row = { gcp_requeststatus: 2, gcp_category: 1, gcp_mattertype: 2, _gcp_requestorname_value: 'owner', gcp_slatrackingjson: JSON.stringify({ schemaVersion: 1, revision: 1, requestId, siteId: 'site', enrolledAt: at, updatedAt: at, steps: [], events: [], notifications: [] }) };
  let reads = 0;
  return { row, reads: () => reads, dependencies: { portal: () => 'https://dev.example', enabled: () => true, io: () => ({ now: () => at, readRequest: async () => { reads++; return { id: requestId, etag: 'W/"1"', row }; }, authorize: async () => {}, loadConfiguration: async () => null, loadCalendars: async () => ({}), resolveContacts: async () => [{ contactId: 'reviewer' }], getSignatureEvidence: async () => ({}) }) } };
}
test('disabled site performs no SLA/schema reads and preserves existing booking operations', async () => {
  const { prepareBookingSlaTransaction } = await import('../dist/src/sla/bookingIntegration.js');
  const f = fixture(); f.dependencies.enabled = () => false;
  assert.equal(await prepareBookingSlaTransaction(operations, context, f.dependencies), operations);
  assert.equal(f.reads(), 0);
});
test('booking event and lifecycle intent join the existing parent guard without another parent write', async () => {
  const { prepareBookingSlaTransaction } = await import('../dist/src/sla/bookingIntegration.js');
  const f = fixture(); const result = await prepareBookingSlaTransaction(operations, context, f.dependencies);
  assert.equal(result.length, 2); assert.equal(result[0].headers['If-Match'], 'W/"1"');
  const doc = JSON.parse(result[0].body.gcp_slatrackingjson);
  assert.equal(doc.events.at(-1).type, 'booking_created');
  assert.equal(doc.notifications[0].eventKey, 'engagement_booked');
  assert.equal(result[0].body.gcp_requeststatus, 3);
  assert.equal(operations[0].body.gcp_slatrackingjson, undefined);
});
test('a parent race cannot pair a fresh SLA document with a stale booking guard', async () => {
  const { prepareBookingSlaTransaction } = await import('../dist/src/sla/bookingIntegration.js');
  const f = fixture();
  await assert.rejects(prepareBookingSlaTransaction(operations, { ...context, request: { ...context.request, '@odata.etag': 'W/"old"' } }, f.dependencies), error => error.status === 409);
});
