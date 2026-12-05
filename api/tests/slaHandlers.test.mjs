import assert from 'node:assert/strict';
import test from 'node:test';
const service = await import('../dist/src/sla/requestHandlers.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const identity = { contactId: id(1), siteId: id(2) };
test('SLA summary rejects oversized/invalid identifiers before privileged data access', async () => {
  assert.equal(typeof service.readSlaSummaries, 'function');
  const io = { now: () => '2026-11-02T01:00:00Z', rows: () => { throw new Error('must not read'); } };
  await assert.rejects(() => service.readSlaSummaries([id(3), 'bad'], identity, io), /100|identifier|GUID/i);
  await assert.rejects(() => service.readSlaSummaries(Array.from({ length: 101 }, () => id(3)), identity, io), /100/);
});
test('SLA summary keeps absent, malformed and unauthorized data distinct', async () => {
  assert.equal(typeof service.readSlaSummaries, 'function');
  const result = await service.readSlaSummaries([id(3), id(4), id(5)], identity, {
    now: () => '2026-11-02T01:00:00Z',
    rows: async () => [{ gcp_requestid: id(3), gcp_slatrackingjson: null }, { gcp_requestid: id(4), gcp_slatrackingjson: '{bad' }],
    calendars: async () => ({}),
  });
  assert.deepEqual(result.requests.map(row => row.trackingState), ['not_tracked', 'unavailable']);
  assert.equal(result.requests.some(row => row.requestId === id(5)), false);
});

test('missing assignment remains unavailable after unrelated workflow events and clears only on matching evidence', async () => {
  const document = { schemaVersion: 1, revision: 2, requestId: id(3), siteId: identity.siteId,
    enrolledAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T01:00:00Z', steps: [], notifications: [],
    events: [{ type: 'booking_created', evidence: { 'assignmentUnavailable:reviewer_approval': true } },
      { type: 'save_review_comments', evidence: {} }] };
  const read = async () => (await service.readSlaSummaries([id(3)], identity, {
    now: () => '2026-11-02T01:00:00Z',
    rows: async () => [{ gcp_requestid: id(3), gcp_slatrackingjson: JSON.stringify(document) }],
    calendars: async () => ({}),
  })).requests[0];
  assert.equal((await read()).trackingState, 'unavailable');
  document.events.push({ type: 'signature', evidence: { 'workflowClosed:prepare_signature': true } });
  assert.equal((await read()).trackingState, 'unavailable');
  document.events.push({ type: 'review', evidence: { 'workflowClosed:reviewer_approval': true } });
  assert.equal((await read()).trackingState, 'tracked');
  document.events.push({ type: 'booking_created', evidence: { 'assignmentUnavailable:reviewer_approval': true } });
  assert.equal((await read()).trackingState, 'unavailable');
  document.steps.push({ instanceId: 'reviewer-cycle-2', stepKey: 'reviewer_approval', cycle: 2,
    status: 'completed', outcome: 'completed_on_time', responsibleContacts: [],
    startedAt: '2026-11-02T00:00:00Z', dueAt: '2026-11-02T02:00:00Z' });
  document.events.push({ type: 'booking_created', startedInstanceIds: ['reviewer-cycle-2'], evidence: {} });
  assert.equal((await read()).trackingState, 'tracked');
  document.events.push({ type: 'booking_created', evidence: { 'assignmentUnavailable:reviewer_approval': true } });
  document.events.push({ type: 'review', completeInstanceIds: ['reviewer-cycle-2'], evidence: {} });
  assert.equal((await read()).trackingState, 'tracked');
});
test('HTTP action handler rejects internal booking and client forged actor fields', async () => {
  assert.equal(typeof service.createRequestActionHandler, 'function');
  let writes = 0;
  const handler = service.createRequestActionHandler({
    authenticate: async () => ({ contactId: id(1), portalBaseUrl: 'https://test.example' }),
    assertMapping: () => {}, assertEnabled: () => {}, runForPortal: async (_portal, task) => task(),
    identity: () => identity, createIo: () => { writes++; throw new Error('No IO allowed'); },
  });
  const request = body => ({ method: 'POST', headers: new Headers(), json: async () => body });
  assert.equal((await handler(request({ requestId: id(3), action: 'booking_created', input: { operationId: id(4) } }), { error() {} })).status, 400);
  assert.equal((await handler(request({ requestId: id(3), action: 'verify', actorContactId: id(9), input: { operationId: id(4) } }), { error() {} })).status, 400);
  assert.equal(writes, 0);
});

test('real workflow role denials return HTTP 403 for isolated roles and never commit', async t => {
  const { authorizeWorkflowAccess } = await import('../dist/src/sla/accessPolicy.js');
  for (const [role, action, active, prepared] of [
    ['Requestor', 'verify', true, false], ['Verifier', 'review', true, false],
    ['Reviewer', 'verify', true, false], ['HOC', 'verify', true, false],
    ['Endorser', 'verify', true, false], ['Working GCPC', 'verify', true, false],
    ['Authenticated Users', 'verify', true, false], ['Administrators', 'verify', false, false],
    ['Requestor', 'signature', true, false],
  ]) {
    await t.test(`${role}: ${action}, active=${active}`, async () => {
      let writes = 0;
      const row = { gcp_requeststatus: 1, _gcp_requestorname_value: id(1), _gcp_company_value: id(8) };
      const handler = service.createRequestActionHandler({
        authenticate: async () => ({ contactId: id(1), portalBaseUrl: 'https://test.example' }),
        assertMapping: () => {}, assertEnabled: () => {}, runForPortal: async (_portal, task) => task(),
        identity: () => identity,
        createIo: () => ({
          readRequest: async () => ({ id: id(3), etag: 'W/"1"', row }),
          authorize: async (actualAction, request, _identity, input) => authorizeWorkflowAccess(actualAction, request, input,
            { contactId: id(1), active, roles: [role], adminRole: 'Administrators', companyId: id(8), prepared, confirmed: false }),
          commit: async () => { writes++; },
        }),
      });
      const response = await handler({ method: 'POST', headers: new Headers(), json: async () => ({ requestId: id(3), action,
        input: { operationId: 'denied-role', ...(action === 'verify' ? { status: 0, comment: 'Not allowed' } : action === 'review' ? { decisionCode: 1 } : { section: 'prepare' }) } }) }, { error() {} });
      assert.equal(response.status, 403);
      assert.equal(response.jsonBody.ok, false);
      assert.match(response.jsonBody.error, /not authorized/i);
      assert.equal(writes, 0);
    });
  }
});

test('a real upstream Dataverse permission failure stays an opaque service error', async () => {
  const { DataverseError } = await import('../dist/src/dataverse/dataverseClient.js');
  const handler = service.createRequestActionHandler({
    authenticate: async () => ({ contactId: id(1), portalBaseUrl: 'https://test.example' }),
    assertMapping: () => {}, assertEnabled: () => {}, runForPortal: async (_portal, task) => task(),
    identity: () => identity, createIo: () => ({ readRequest: async () => { throw new DataverseError('Private upstream diagnostic', 403); } }),
  });
  const response = await handler({ method: 'POST', headers: new Headers(), json: async () => ({ requestId: id(3), action: 'verify', input: { operationId: 'upstream-denied', status: 0, comment: 'Cannot read' } }) }, { error() {} });
  assert.equal(response.status, 502);
  assert.doesNotMatch(response.jsonBody.error, /private upstream/i);
});
