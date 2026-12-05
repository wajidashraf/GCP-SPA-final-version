import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestStatusIo, requestStatusAccessFilter } from '../dist/src/dataverse/requestStatuses.js';
import { createWorkflowReadIo, readFreshWorkflowSignatures } from '../dist/src/sla/workflowReadHandlers.js';

const id = number => `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const contactId = id(1); const siteId = id(2); const companyId = id(3); const roleId = id(4);
const identity = { contactId, siteId, dataverseUrl: 'https://org.example.test' };

function fixture(contact) {
  const calls = [];
  const io = createRequestStatusIo({
    get: async path => { calls.push(path); return contact; },
    roles: async subject => { calls.push(`roles:${subject}`); return []; },
    collection: async path => {
      calls.push(path);
      return [
        { powerpagecomponentid: roleId, powerpagecomponenttype: 11, content: JSON.stringify({ websiteid: siteId, authenticatedusersrole: true, anonymoususersrole: false }) },
        { powerpagecomponentid: id(5), powerpagecomponenttype: 18, content: JSON.stringify({ websiteid: siteId, entitylogicalname: 'gcp_request', read: true, scope: 756150000, adx_entitypermission_webrole: [roleId] }) },
      ];
    },
  });
  return { io, calls };
}

test('production shared read access verifies current contact identity and active state before any role grants', async () => {
  for (const contact of [undefined, {}, { contactid: id(99), statecode: 0 }, { contactid: contactId, statecode: 1 }, { contactid: contactId, statecode: null }]) {
    const { io, calls } = fixture(contact);
    await assert.rejects(io.getAccess(contactId, siteId), error => error.status === 403 && /active authenticated contact/.test(error.message));
    assert.equal(calls.length, 1);
    assert.match(calls[0], /\$select=contactid,statecode,_parentcustomerid_value/);
  }
});

test('active contacts retain deployed implicit authenticated role and account-type handling', async () => {
  const contact = { contactid: contactId, statecode: 0, _parentcustomerid_value: companyId, '_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname': 'account' };
  const { io } = fixture(contact);
  const access = await io.getAccess(contactId, siteId);
  assert.deepEqual(access.roles, [roleId]);
  assert.equal(access.accountId, companyId);
  assert.equal(requestStatusAccessFilter(identity, access), '');
  contact['_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname'] = 'contact';
  assert.equal((await io.getAccess(contactId, siteId)).accountId, null);
});

test('inactive signed contact cannot reach fresh signature parent or image queries', async () => {
  const access = fixture({ contactid: contactId, statecode: 1 });
  let privilegedReads = 0;
  const readIo = createWorkflowReadIo({ access: access.io, get: async () => { privilegedReads++; throw new Error('must not read'); } });
  await assert.rejects(readFreshWorkflowSignatures(id(6), identity, readIo), error => error.status === 403);
  assert.equal(privilegedReads, 0);
  assert.equal(access.calls.length, 1);
});
