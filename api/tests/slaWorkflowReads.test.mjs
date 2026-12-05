import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowReadIo, readFreshWorkflowRequest, readFreshWorkflowSignatures, createFreshWorkflowRequestHandler, createFreshWorkflowSignaturesHandler } from '../dist/src/sla/workflowReadHandlers.js';
import { signatureSectionForRequest } from '../dist/src/sla/signatureSections.js';
import { isUsableWorkflowSignatureUrl } from '../dist/src/sla/workflowIo.js';
import { SlaServiceError } from '../dist/src/sla/portalScope.js';

const id = number => `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const requestId = id(1); const siteId = id(2); const contactId = id(3);
const identity = { contactId, siteId };
const FV = '@OData.Community.Display.V1.FormattedValue';
const signature = (number = 4) => ({ gcp_signatureid: id(number), _gcp_request_value: requestId, _gcp_signatory_value: contactId, gcp_name: 'person@example.test', gcp_signurl: 'https://company.sharepoint.com/signature.png', createdon: '2026-11-02T12:00:00Z', [`_gcp_signatory_value${FV}`]: 'Person', secret: 'must not return' });
const parent = tracking => ({ gcp_requestid: requestId, '@odata.etag': 'W/"5"', gcp_reviewercomments: 'Current comments', gcp_decisioncode: 2, gcp_requeststatus: 16, gcp_outcome: 4, gcp_lastupdateddate: '2026-11-02T11:00:00Z', [`_gcp_reviewedby_value${FV}`]: 'Reviewer', gcp_slatrackingjson: tracking, gcp_documentsurl: 'must not return' });
const document = events => JSON.stringify({ schemaVersion: 1, requestId, siteId, events });
const event = (number, section, actor = contactId) => ({ type: 'signature', actorContactId: actor, evidence: { signatureId: id(number), signatureSection: section, signatoryContactId: actor } });
const signatureUrlUsable = value => isUsableWorkflowSignatureUrl(value, 'company.sharepoint.com');

test('authoritative signatures distinguish mapped sections, unknown tracked evidence, HOC and legacy', async () => {
  const rows = [signature(), signature(5), { ...signature(6), gcp_name: 'HOC' }];
  const io = { request: async () => parent(document([event(4, 'prepare')])), signatures: async () => rows, signatureUrlUsable };
  const result = await readFreshWorkflowSignatures(requestId, identity, io);
  assert.deepEqual(result.signatures.map(row => row.section), ['prepare', null, 'hoc']);
  assert.equal(result.signatures[0].signatoryName, 'Person');
  assert.equal(result.signatures[0].secret, undefined);
  assert.equal(result.signatures[0].gcp_signurl, undefined);
  io.request = async () => parent(null);
  const legacy = await readFreshWorkflowSignatures(requestId, identity, io);
  assert.equal(legacy.signatures[0].section, undefined);
  assert.equal(legacy.signatures[2].section, 'hoc');
});

test('workflow signature projection clears unusable image URLs while preserving saved row identity and section', async () => {
  const rows = ['https://company.sharepoint.com/signature.png', 'https://other.sharepoint.com/signature.png', 'http://company.sharepoint.com/signature.png', '', null].map((value, index) => ({ ...signature(4 + index), gcp_signurl: value }));
  const io = { request: async () => parent(document(rows.map(row => event(Number(row.gcp_signatureid.slice(-12)), 'prepare')))), signatures: async () => rows, signatureUrlUsable };
  const result = await readFreshWorkflowSignatures(requestId, identity, io);
  assert.equal(result.signatures[0].signUrl, rows[0].gcp_signurl);
  assert.deepEqual(result.signatures.slice(1).map(row => row.signUrl), [null, null, null, null]);
  assert.deepEqual(result.signatures.map(row => row.id), rows.map(row => row.gcp_signatureid));
  assert.ok(result.signatures.every(row => row.section === 'prepare'));
  assert.equal(rows[1].gcp_signurl, 'https://other.sharepoint.com/signature.png');
});

test('signature evidence requires matching request, actor and signatory; conflicting sections fail closed', () => {
  assert.equal(signatureSectionForRequest(requestId, siteId, document([event(4, 'prepare'), event(4, 'confirm')]), signature()), null);
  assert.equal(signatureSectionForRequest(requestId, siteId, document([event(4, 'prepare', id(99))]), signature()), null);
  assert.equal(signatureSectionForRequest(requestId, siteId, document([event(4, 'prepare')]), { ...signature(), _gcp_request_value: id(99) }), null);
});

test('parent authorization precedes signature access and wrong site or malformed tracking fails closed', async () => {
  let signatureReads = 0;
  const io = { request: async () => null, signatures: async () => { signatureReads++; return []; } };
  await assert.rejects(readFreshWorkflowSignatures(requestId, identity, io), /unavailable/);
  assert.equal(signatureReads, 0);
  for (const raw of ['{', JSON.stringify({ schemaVersion: 1, requestId, siteId: id(99), events: [] })]) {
    io.request = async () => parent(raw);
    await assert.rejects(readFreshWorkflowSignatures(requestId, identity, io), /section evidence/);
  }
  assert.equal(signatureReads, 0);
});

test('fresh review snapshots expose current ETag and only the approved audit and comment fields', async () => {
  const result = await readFreshWorkflowRequest(requestId, identity, { request: async () => parent(null) });
  assert.equal(result.request['@odata.etag'], 'W/"5"');
  assert.equal(result.request.gcp_reviewercomments, 'Current comments');
  assert.equal(result.request.gcp_lastupdateddate, '2026-11-02T11:00:00Z');
  assert.equal(result.request[`_gcp_reviewedby_value${FV}`], 'Reviewer');
  assert.equal(result.request.gcp_documentsurl, undefined);
  assert.equal(result.request.gcp_slatrackingjson, undefined);
});

test('fresh workflow snapshot keeps the new status consistent with current acceptance and letter evidence', async () => {
  const current = { ...parent(null), gcp_requeststatus: 12, gcp_reviewdate: '2026-11-01T10:00:00Z', gcp_submittedon: '2026-10-30T10:00:00Z',
    gcp_acceptancedate: '2026-11-02', gcp_acknowledgementdate: null, gcp_endorsementdate: '2026-11-02',
    gcp_reviewconclusioncode1a: false, gcp_reviewconclusioncode1b: false, gcp_reviewconclusioncode1bcomment: '',
    gcp_reviewconclusioncode2: true, gcp_reviewconclusioncode3: false,
    gcp_acklettertextcontent: null, gcp_endorselettertextcontent: 'Current saved endorsement letter' };
  const result = await readFreshWorkflowRequest(requestId, identity, { request: async () => current });
  assert.equal(result.request.gcp_requeststatus, 12);
  assert.equal(result.request.gcp_reviewconclusioncode1a, false);
  assert.equal(result.request.gcp_reviewconclusioncode2, true);
  assert.equal(result.request.gcp_reviewconclusioncode1bcomment, '');
  assert.equal(result.request.gcp_acceptancedate, '2026-11-02');
  assert.equal(result.request.gcp_endorsementdate, '2026-11-02');
  assert.equal(result.request.gcp_acklettertextcontent, null);
  assert.equal(result.request.gcp_endorselettertextcontent, 'Current saved endorsement letter');
  assert.equal(result.request.gcp_reviewdate, current.gcp_reviewdate);
  assert.equal(result.request.gcp_submittedon, current.gcp_submittedon);
  assert.equal(result.request.gcp_slatrackingjson, undefined);
  assert.equal(result.request.gcp_documentsurl, undefined);
});

test('production read adapter applies actual deployed contact scope and paginates signature records', async () => {
  const reads = []; const accesses = [];
  const io = createWorkflowReadIo({ apiBase: () => 'https://org.example.test/api/data/v9.2/', sharepointHostname: () => 'company.sharepoint.com', access: {
    getAccess: async (callerContact, callerSite) => {
      accesses.push([callerContact, callerSite]);
      return { roles: [id(20)], accountId: null, permissions: [{ entitylogicalname: 'gcp_request', read: true, websiteid: siteId, scope: 756150001, contactrelationship: 'gcp_request_RequestorName_contact', adx_entitypermission_webrole: [id(20)] }] };
    },
  }, get: async path => {
    reads.push(path);
    if (path.startsWith('gcp_requests?')) return { value: [parent(null)] };
    if (path.includes('$skiptoken')) return { value: [signature(5)] };
    return { value: [signature(4)], '@odata.nextLink': 'https://org.example.test/api/data/v9.2/gcp_signatures?$skiptoken=next' };
  } });
  const result = await readFreshWorkflowSignatures(requestId, identity, io);
  assert.equal(result.signatures.length, 2);
  assert.deepEqual(accesses, [[contactId, siteId]]);
  assert.match(decodeURIComponent(reads[0]), new RegExp(`gcp_requestid eq ${requestId} and \\(_gcp_requestorname_value eq ${contactId}\\)`));
});

test('no deployed request read grant performs no privileged parent or signature read', async () => {
  let reads = 0;
  const io = createWorkflowReadIo({ access: { getAccess: async () => ({ roles: [], accountId: null, permissions: [] }) }, get: async () => { reads++; throw new Error('must not read'); } });
  await assert.rejects(readFreshWorkflowSignatures(requestId, identity, io), /unavailable/);
  assert.equal(reads, 0);
});

test('fresh read handlers authenticate, verify mapping and activation before constructing privileged IO', async () => {
  let ioCreated = 0;
  const dependencies = { authenticate: async () => ({ contactId, portalBaseUrl: 'https://portal.example.test' }), assertMapping: () => {}, assertEnabled: () => {}, runForPortal: async (_portal, task) => task(), identity: () => identity,
    createIo: () => { ioCreated++; return { request: async () => parent(null), signatures: async () => [signature()], signatureUrlUsable }; } };
  const request = body => ({ method: 'POST', headers: new Headers(), json: async () => body });
  const context = { error() {} };
  for (const create of [createFreshWorkflowRequestHandler, createFreshWorkflowSignaturesHandler]) {
    const handler = create(dependencies);
    assert.equal((await handler(request({ requestId, actorContactId: id(99) }), context)).status, 400);
    assert.equal((await handler(request({ requestId }), context)).status, 200);
  }
  assert.equal(ioCreated, 2);
  const disabled = createFreshWorkflowSignaturesHandler({ ...dependencies, assertEnabled: () => { throw new SlaServiceError('Disabled', 503); } });
  assert.equal((await disabled(request({ requestId }), context)).status, 503);
  assert.equal(ioCreated, 2);
});
