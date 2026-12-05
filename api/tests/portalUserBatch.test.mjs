import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChangeSet } from '../dist/src/dataverse/dataverseBatch.js';
const id = '00000000-0000-0000-0000-000000000001';
const path = `adx_invitations(${id})/adx_invitation_mspp_webrole_powerpagecomponent/$ref`;
test('native invitation role references share the atomic changeset', () => {
  const result = buildChangeSet([
    { method: 'PATCH', path: `adx_invitations(${id})`, headers: { 'If-None-Match': '*' }, body: { adx_name: 'Test' } },
    { method: 'POST', path, headers: {}, body: { '@odata.id': `https://dev.crm.dynamics.com/api/data/v9.2/powerpagecomponents(${id})` } },
  ], 'https://dev.crm.dynamics.com/api/data/v9.2');
  assert.ok(result.body.includes(`POST https://dev.crm.dynamics.com/api/data/v9.2/${path} HTTP/1.1`));
  assert.equal((result.body.match(/Content-Type: multipart\/mixed; boundary=changeset_/g) ?? []).length, 1);
});
test('association support does not permit arbitrary methods, paths or injected headers', () => {
  for (const patch of [{ method: 'DELETE' }, { path: 'https://attacker.test' }, { path: `${path}\r\nInjected: yes` }, { path: `contacts(${id})/anything/$ref` }, { headers: { Authorization: 'no' } }]) {
    assert.throws(() => buildChangeSet([{ method: 'POST', path, headers: {}, body: {}, ...patch }], 'https://dev.crm.dynamics.com/api/data/v9.2'));
  }
});
