import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowIo, isUsableWorkflowSignatureUrl, workflowSignatureId } from '../dist/src/sla/workflowIo.js';
import { executeWorkflowAction } from '../dist/src/sla/workflowService.js';

const id = number => `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const siteId = id(100);
const requestId = id(101);
const companyId = id(102);
const person = number => ({ contactid: id(number), statecode: 0, fullname: `Person ${number}`, emailaddress1: `person${number}@example.test`, _parentcustomerid_value: companyId, '_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname': 'account' });
const identity = { contactId: id(1), siteId };
const input = { operationId: 'operation-1' };
const url = 'https://company.sharepoint.com/sites/gcp/signatures/one.png';
const signature = (number, contactId = id(1), name = 'person1@example.test', signUrl = url) => ({ gcp_signatureid: id(number), _gcp_signatory_value: contactId, _gcp_request_value: requestId, gcp_name: name, gcp_signurl: signUrl });

test('ticket status writes can be enabled independently for each authenticated portal', () => {
  const setting = 'REQUEST_TICKET_STATUS_ENABLED_PORTALS';
  const original = process.env[setting];
  const dev = 'https://dev.example.test';
  const prod = 'https://prod.example.test';
  const enabled = portal => createWorkflowIo({ dependencies: {
    portalBaseUrl: () => portal,
  } }).ticketStatusEnabled;

  try {
    delete process.env[setting];
    assert.equal(enabled(dev), false);
    process.env[setting] = ` ${dev}/ `;
    assert.equal(enabled(dev), true);
    assert.equal(enabled(prod), false);
    assert.equal(enabled(undefined), false);
    process.env[setting] = `${dev},${prod}`;
    assert.equal(enabled(dev), true);
    assert.equal(enabled(prod), true);
  } finally {
    if (original === undefined) delete process.env[setting];
    else process.env[setting] = original;
  }
});

function fixture(patch = {}, selectedSlotId) {
  const state = {
    request: { gcp_requestid: requestId, '@odata.etag': 'W/"7"', gcp_requeststatus: 1, gcp_category: 1, gcp_mattertype: 1, gcp_soacode: 1, gcp_acknowledgement: true, _gcp_requestorname_value: id(1), _gcp_company_value: companyId },
    people: [person(1), person(2), person(3)],
    roles: ['Reviewer'],
    roster: [{ gcp_signatorymember1id: id(30), gcp_email: 'person1@example.test', gcp_group: 1 }, { gcp_signatorymember1id: id(31), gcp_email: 'person2@example.test', gcp_group: 2 }, { gcp_signatorymember1id: id(32), gcp_group: null, gcp_preparedcount: 1, gcp_confirmcount: 1 }],
    saved: [], reusable: null, pool: { Verifier: [person(2), person(3)], Reviewer: [person(2), person(3)], HOC: [person(3)], Endorser: [person(2)] },
    engagements: [], slot: { _gcp_attendee_value: id(2) }, children: [{ gcp_rtprequestid: id(40), gcp_specialproject: true }], bidders: [{ gcp_pblbiddersid: id(41) }],
    concurrency: true, pinnedSite: siteId, ...patch,
  };
  const reads = []; const transactions = [];
  const get = async path => {
    reads.push(path);
    const decoded = decodeURIComponent(path);
    if (decoded.startsWith('EntityDefinitions')) return { IsOptimisticConcurrencyEnabled: state.concurrency };
    if (decoded.startsWith('gcp_requests(')) return state.request;
    if (decoded.startsWith('contacts(')) {
      if (decoded.includes('/roles?')) return state.rolePages ? state.rolePages(path) : { value: state.roles.map((name, index) => ({ roleid: id(70 + index), name })) };
      return state.people.find(row => decoded.startsWith(`contacts(${row.contactid})`));
    }
    if (decoded.startsWith('contacts?')) {
      const role = Object.keys(state.pool).find(name => decoded.includes(`r/name eq '${name}'`));
      if (state.contactPages && !role) return state.contactPages(path);
      return { value: role ? state.pool[role] : state.people.filter(row => row.statecode === 0) };
    }
    if (decoded.startsWith('gcp_signatorymember1s?')) return { value: state.roster };
    if (decoded.startsWith('gcp_signatures(')) return state.reusable;
    if (decoded.startsWith('gcp_signatures?')) return { value: state.saved };
    if (decoded.startsWith('gcp_engagementses?')) return { value: state.engagements };
    if (decoded.startsWith('gcp_slots(')) return state.slot;
    if (decoded.startsWith('gcp_pblbidderses?')) return { value: state.bidders };
    if (decoded.startsWith('gcp_rtprequests?') || decoded.startsWith('gcp_pblrequests?')) return { value: state.children };
    throw new Error(`Unexpected adapter query: ${path}`);
  };
  const io = createWorkflowIo({ selectedSlotId, dependencies: { get, siteId: () => state.pinnedSite, apiBase: () => 'https://org.example.test/api/data/v9.2/', roleConfig: () => ({ adminWebRoleName: 'Administrators', webRoleContactNav: 'roles', webRoleIdAttr: 'roleid', webRoleNameAttr: 'name' }), sharepointHostname: () => 'company.sharepoint.com', transact: async operations => transactions.push(operations), configuration: async () => null, calendars: async () => new Map() } });
  const request = () => ({ id: requestId, etag: 'W/"7"', row: state.request });
  return { state, io, reads, transactions, request };
}

test('production authorization reads the signed contact and exact pinned-site role membership', async () => {
  const f = fixture();
  await f.io.authorize('review', f.request(), identity, input);
  assert.ok(f.reads.some(path => path.startsWith(`contacts(${identity.contactId})?`)));
  assert.ok(f.reads.some(path => path.includes(`/roles?`) && path.includes(`_powerpagesiteid_value eq ${siteId}`)));
  f.state.roles = ['Verifier'];
  await assert.rejects(f.io.authorize('review', f.request(), identity, input), /not authorized/);
  f.state.people[0].statecode = 1;
  f.state.roles = ['Administrators'];
  await assert.rejects(f.io.authorize('review', f.request(), identity, input), /not authorized/);
});

test('wrong or missing site mapping fails before any Dataverse read', async () => {
  const f = fixture();
  await assert.rejects(f.io.authorize('review', f.request(), { ...identity, siteId: id(999) }, input), /authenticated site/);
  assert.deepEqual(f.reads, []);
  f.state.pinnedSite = undefined;
  await assert.rejects(f.io.readRequest(requestId), /server-pinned/);
  assert.deepEqual(f.reads, []);
});

test('authorization follows every role page instead of guessing from the first page', async () => {
  const f = fixture({ roles: [] });
  f.state.rolePages = path => path.includes('$skiptoken') ? { value: [{ roleid: id(79), name: 'Reviewer' }] } : { value: [], '@odata.nextLink': `https://org.example.test/api/data/v9.2/contacts(${id(1)})/roles?$skiptoken=two` };
  await f.io.authorize('review', f.request(), identity, input);
  assert.ok(f.reads.some(path => path.includes('/roles?$skiptoken=two')));
});

test('request read rejects malformed or foreign-site tracking before role queries', async () => {
  const f = fixture();
  for (const raw of ['{', '{}', JSON.stringify({ schemaVersion: 1, requestId, siteId: id(999), events: [], steps: [], notifications: [] })]) {
    f.state.request.gcp_slatrackingjson = raw;
    await assert.rejects(f.io.readRequest(requestId), /identity or schema mismatch/);
  }
  assert.ok(f.reads.every(path => path.startsWith('gcp_requests(')));
});

test('HOC must belong to the actual account company; contact-parent lookup does not qualify', async () => {
  const f = fixture({ roles: ['HOC'] });
  await f.io.authorize('acceptance', f.request(), identity, input);
  f.state.people[0]['_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname'] = 'contact';
  await assert.rejects(f.io.authorize('acceptance', f.request(), identity, input), /not authorized/);
  f.state.roles = ['Administrators'];
  await f.io.authorize('acceptance', f.request(), identity, input);
});

test('booking is limited to owner/admin and signature eligibility uses the roster without a role prerequisite', async () => {
  const f = fixture({ roles: [] });
  await f.io.authorize('booking_created', f.request(), identity, input);
  await f.io.authorize('signature', f.request(), identity, { ...input, section: 'prepare' });
  await assert.rejects(f.io.authorize('signature', f.request(), identity, { ...input, section: 'confirm' }), /not authorized/);
  f.state.roles = ['Reviewer'];
  await assert.rejects(f.io.authorize('booking_created', f.request(), { contactId: id(2), siteId }, input), /not authorized/);
});

test('RTP waiver checks the actual child flag and denies every other matter', async () => {
  const f = fixture({ roles: ['Verifier'] });
  await f.io.authorize('verify', f.request(), identity, { ...input, status: 19 });
  f.state.children[0].gcp_specialproject = false;
  await assert.rejects(f.io.authorize('verify', f.request(), identity, { ...input, status: 19 }), /special project/);
  f.state.request.gcp_mattertype = 2;
  await assert.rejects(f.io.authorize('verify', f.request(), identity, { ...input, status: 19 }), /special project/);
});

test('assignment roles are site-scoped; verifier members stay shared and selected reviewers stay narrow', async () => {
  const f = fixture({}, id(50));
  const verifier = await f.io.resolveContacts('verifier_approval', f.request(), input);
  assert.deepEqual(verifier.map(row => row.contactId), [id(2), id(3)]);
  assert.deepEqual((await f.io.resolveContacts('reviewer_approval', f.request(), input)).map(row => row.contactId), [id(2)]);
  f.state.slot._gcp_attendee_value = id(999);
  assert.deepEqual(await f.io.resolveContacts('reviewer_approval', f.request(), input), []);
  f.state.slot = {};
  assert.deepEqual(await f.io.resolveContacts('reviewer_approval', f.request(), input), []);
  assert.ok(f.reads.filter(path => decodeURIComponent(path).includes('/any(')).every(path => decodeURIComponent(path).includes(`r/_powerpagesiteid_value eq ${siteId}`)));
});

test('no selected booking uses all reviewer members and roster contact reads follow pagination', async () => {
  const f = fixture();
  assert.deepEqual((await f.io.resolveContacts('reviewer_rereview', f.request(), input)).map(row => row.contactId), [id(2), id(3)]);
  f.state.contactPages = path => path.includes('$skiptoken') ? { value: [person(1)] } : { value: [person(2)], '@odata.nextLink': 'https://org.example.test/api/data/v9.2/contacts?$skiptoken=two' };
  assert.deepEqual((await f.io.resolveContacts('prepare_signature', f.request(), input)).map(row => row.contactId), [id(1)]);
  f.state.contactPages = () => ({ value: [], '@odata.nextLink': 'https://other.example.test/api/data/v9.2/contacts?$skiptoken=two' });
  await assert.rejects(f.io.resolveContacts('prepare_signature', f.request(), input), /outside this environment/);
});

test('required data validates acknowledgement, child presence and PBL bidder presence', async () => {
  const f = fixture();
  await f.io.validateAssociatedData(f.request());
  f.state.request.gcp_acknowledgement = false;
  await assert.rejects(f.io.validateAssociatedData(f.request()), /acknowledgement/);
  f.state.request.gcp_acknowledgement = true;
  f.state.children = [];
  await assert.rejects(f.io.validateAssociatedData(f.request()), /data is missing/);
  f.state.request.gcp_soacode = 2;
  f.state.children = [{ gcp_pblrequestid: id(60) }];
  f.state.bidders = [];
  await assert.rejects(f.io.validateAssociatedData(f.request()), /PBL bidder/);
  assert.ok(f.reads.some(path => decodeURIComponent(path).includes(`_gcp_pblrequest_value eq ${id(60)}`)));
});

test('signature evidence rejects untrusted hosts and verifies reusable signatures against actual ownership', async () => {
  const f = fixture();
  await assert.rejects(f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare', signUrl: 'https://attacker.test/one.png' }, identity), /SharePoint/);
  f.state.reusable = signature(55, id(2));
  await assert.rejects(f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare', existingSignatureId: id(55) }, identity), /does not belong/);
  f.state.reusable = signature(55);
  const evidence = await f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare', existingSignatureId: id(55) }, identity);
  assert.equal(evidence.signature.body.gcp_signurl, url);
  assert.equal(evidence.signature.body['gcp_Signatory@odata.bind'], `/contacts(${id(1)})`);
  assert.equal(evidence.signature.id, workflowSignatureId(input.operationId, requestId, id(1), 'prepare'));
  assert.notEqual(evidence.signature.id, workflowSignatureId(input.operationId, requestId, id(1), 'confirm'));
});

test('only valid saved signatures count toward actual roster thresholds and duplicate emails do not multiply credit', async () => {
  const f = fixture({ saved: [signature(51), signature(52, id(2), 'person2@example.test')] });
  assert.equal((await f.io.getSignatureEvidence('complete_review', f.request(), input, identity)).thresholdsMet, true);
  f.state.saved[1].gcp_signurl = 'http://company.sharepoint.com/one.png';
  assert.equal((await f.io.getSignatureEvidence('complete_review', f.request(), input, identity)).thresholdsMet, false);
  f.state.saved[1].gcp_signurl = url;
  f.state.people.push({ ...person(4), emailaddress1: 'person1@example.test' });
  f.state.saved.push(signature(53, id(4)));
  f.state.roster[2].gcp_preparedcount = 2;
  assert.equal((await f.io.getSignatureEvidence('complete_review', f.request(), input, identity)).thresholdsMet, false);
});

test('legacy email signatures require unambiguous active identity; HOC signatures require the current actor', async () => {
  const f = fixture({ saved: [signature(51, null)] });
  assert.equal((await f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare' }, identity)).signature.body, undefined);
  f.state.people.push({ ...person(4), emailaddress1: 'person1@example.test' });
  await assert.rejects(f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare' }, identity), /SharePoint/);
  f.state.saved = [signature(52, id(2), 'HOC')];
  assert.equal((await f.io.getSignatureEvidence('acceptance', f.request(), input, identity)).hocSigned, false);
  f.state.saved = [signature(53, id(1), 'HOC')];
  assert.equal((await f.io.getSignatureEvidence('acceptance', f.request(), input, identity)).hocSigned, true);
});

test('guarded parent and deterministic signature creation are one transaction; unsafe concurrency fails closed', async () => {
  const f = fixture();
  const { signature: mutation } = await f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare', signUrl: url }, identity);
  await f.io.commit(requestId, 'W/"7"', { gcp_requeststatus: 5 }, mutation);
  assert.equal(f.transactions.length, 1);
  assert.deepEqual(f.transactions[0].map(operation => operation.headers), [{ 'If-Match': 'W/"7"' }, { 'If-None-Match': '*' }]);
  assert.equal(f.transactions[0][1].path, `gcp_signatures(${mutation.id})`);
  f.state.concurrency = false;
  await assert.rejects(f.io.commit(requestId, 'W/"7"', {}, mutation), /optimistic concurrency/);
  assert.equal(f.transactions.length, 1);
});

test('full workflow executes the real authorization and guarded commit adapter', async () => {
  const f = fixture({ roles: [] });
  const result = await executeWorkflowAction(requestId, 'finalize_submission', input, identity, f.io);
  assert.equal(result.document.siteId, siteId);
  assert.equal(f.transactions.length, 1);
  assert.equal(JSON.parse(f.transactions[0][0].body.gcp_slatrackingjson).events[0].actorContactId, id(1));
  const notifications = JSON.parse(f.transactions[0][0].body.gcp_slatrackingjson).notifications;
  assert.equal(notifications.filter(notice => notice.kind === 'lifecycle' && notice.audience === 'verifier').length, 2);
  assert.equal(notifications.find(notice => notice.audience === 'requester').contactId, id(1));
});

test('signature URL validation rejects credentials, alternate ports, HTTP and lookalike hosts', () => {
  assert.equal(isUsableWorkflowSignatureUrl(url, 'company.sharepoint.com'), true);
  for (const candidate of ['http://company.sharepoint.com/a.png', 'https://company.sharepoint.com.attacker.test/a.png', 'https://user@company.sharepoint.com/a.png', 'https://company.sharepoint.com:444/a.png', 'https://company.sharepoint.com/']) {
    assert.equal(isUsableWorkflowSignatureUrl(candidate, 'company.sharepoint.com'), false);
  }
});

const tracked = events => JSON.stringify({ schemaVersion: 1, requestId, siteId, revision: 1, steps: [], notifications: [], events });
const signatureEvent = (signatureId, section, contactId = id(1)) => ({ type: 'signature', actorContactId: contactId, evidence: { signatureId, signatureSection: section, signatoryContactId: contactId } });

test('tracked requests require the actual saved signature section for each independent threshold', async () => {
  const f = fixture({ saved: [signature(51)], roster: [
    { gcp_signatorymember1id: id(30), gcp_email: 'person1@example.test', gcp_group: 1 },
    { gcp_signatorymember1id: id(31), gcp_email: 'person1@example.test', gcp_group: 2 },
    { gcp_signatorymember1id: id(32), gcp_group: null, gcp_preparedcount: 1, gcp_confirmcount: 1 },
  ] });
  f.state.request.gcp_slatrackingjson = tracked([signatureEvent(id(51), 'prepare')]);
  assert.equal((await f.io.getSignatureEvidence('complete_review', f.request(), input, identity)).thresholdsMet, false);
  const existing = await f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'prepare' }, identity);
  assert.equal(existing.signature.id, id(51));
  assert.equal(existing.signature.body, undefined);
  await assert.rejects(f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'confirm' }, identity), /SharePoint/);
  const confirmation = await f.io.getSignatureEvidence('signature', f.request(), { ...input, section: 'confirm', signUrl: url }, identity);
  assert.ok(confirmation.signature.body);
  assert.notEqual(confirmation.signature.id, id(51));
  f.state.saved.push(signature(52));
  f.state.request.gcp_slatrackingjson = tracked([signatureEvent(id(51), 'prepare'), signatureEvent(id(52), 'confirm')]);
  assert.equal((await f.io.getSignatureEvidence('complete_review', f.request(), input, identity)).thresholdsMet, true);
});

test('unknown or falsely attributed tracked signature evidence cannot satisfy thresholds', async () => {
  const f = fixture({ saved: [signature(51), signature(52, id(2), 'person2@example.test')] });
  for (const events of [[], [signatureEvent(id(51), 'prepare', id(2)), signatureEvent(id(52), 'confirm', id(2))], [signatureEvent(id(51), 'confirm'), signatureEvent(id(52), 'confirm', id(2))]]) {
    f.state.request.gcp_slatrackingjson = tracked(events);
    assert.equal((await f.io.getSignatureEvidence('complete_review', f.request(), input, identity)).thresholdsMet, false);
  }
});
