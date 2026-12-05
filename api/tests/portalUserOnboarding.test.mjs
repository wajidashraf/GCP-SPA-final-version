import assert from 'node:assert/strict';
import test from 'node:test';
const { createPortalUserService, portalUserRecordId } = await import('../dist/src/portalUsers/service.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const identity = { contactId: id(1), siteId: id(2), portalOrigin: 'https://dev.example.test', organization: 'https://org.example.test' };
const input = () => ({ action: 'create', firstName: 'Test', lastName: 'Person', email: 'person@example.test', companyId: id(3), roleIds: [id(4)] });
function fixture() {
  const state = { admin: true, reads: 0, commits: 0, sends: 0, contacts: [], invites: new Map(), now: Date.parse('2026-11-05T04:00:00Z'), mailFailure: false, commitUncertain: false, identities: 0 };
  const io = {
    isAdmin: async () => state.admin,
    findContacts: async email => { state.reads++; return state.contacts.filter(contact => contact.email.toLowerCase() === email); },
    getContact: async contactId => state.contacts.find(contact => contact.contactId === contactId) ?? null,
    getAccount: async () => ({ id: id(3), name: 'Company', active: true }),
    listRoles: async () => [{ id: id(4), name: 'Requestor' }, { id: id(5), name: 'Authenticated Users' }],
    hasIdentity: async () => state.identities > 0,
    getInvitation: async inviteId => state.invites.get(inviteId) ?? null,
    findOtherInvitations: async () => false,
    create: async (contact, invitation) => {
      state.commits++;
      if (contact) state.contacts.push({ ...contact, active: true });
      state.invites.set(invitation.id, { ...invitation, etag: 'W/"1"', active: true, redemptions: 0, single: true });
      if (state.commitUncertain) throw new Error('uncertain transport result');
    },
    renew: async (invitation, code, expiresAt) => {
      const current = state.invites.get(invitation.id);
      if (current.etag !== invitation.etag) throw new Error('concurrent update');
      state.invites.set(invitation.id, { ...current, code, expiresAt, etag: 'W/"2"' });
    },
    send: async () => { state.sends++; if (state.mailFailure) throw new Error('transport timeout'); },
    now: () => state.now,
    newCode: () => 'server-only-code-123456789012345678901234567890',
  };
  return { state, io, execute: body => createPortalUserService(io).execute(body, identity) };
}

test('non-admin is rejected before privileged target reads or writes', async () => {
  const f = fixture(); f.state.admin = false;
  await assert.rejects(f.execute(input()), error => error.status === 403);
  assert.equal(f.state.reads, 0); assert.equal(f.state.commits, 0);
});
test('unknown fields, malformed email and cross-site/implicit roles are rejected', async () => {
  for (const patch of [{ email: 'invalid' }, { roleIds: [id(9)] }, { roleIds: [id(5)] }, { companyId: 'not-a-guid' }, { roleIds: [] }, { password: 'never-accepted' }]) {
    const f = fixture();
    await assert.rejects(f.execute({ ...input(), ...patch }), error => error.status === 400);
    assert.equal(f.state.commits, 0); assert.equal(f.state.sends, 0);
  }
});
test('creation prepares the Contact and pending invitation atomically and sends one email', async () => {
  const f = fixture(); const result = await f.execute({ ...input(), email: ' Person@Example.Test ' });
  assert.equal(result.emailStatus, 'accepted');
  assert.equal(result.contact.email, 'person@example.test');
  assert.equal(result.invitation.status, 'pending');
  assert.deepEqual(result.invitation.roles, [{ id: id(4), name: 'Requestor' }]);
  assert.equal(Date.parse(result.invitation.expiresAt) - f.state.now, 7 * 86400000);
  assert.equal(f.state.contacts.length, 1); assert.equal(f.state.invites.size, 1); assert.equal(f.state.sends, 1);
  assert.ok(!JSON.stringify(result).includes('server-only-code'));
  assert.ok(!JSON.stringify(result).includes('invitation='));
});
test('repeated create reconciles without duplicate Contact, invitation or automatic mail replay', async () => {
  const f = fixture(); const first = await f.execute(input()); const second = await f.execute(input());
  assert.equal(first.contact.contactId, second.contact.contactId);
  assert.equal(second.emailStatus, 'not_sent');
  assert.equal(f.state.contacts.length, 1); assert.equal(f.state.invites.size, 1); assert.equal(f.state.sends, 1);
});
test('a committed transaction with an uncertain response is reconciled without sending blindly', async () => {
  const f = fixture(); f.state.commitUncertain = true;
  const result = await f.execute(input());
  assert.equal(result.emailStatus, 'not_sent'); assert.equal(f.state.sends, 0);
  assert.equal(f.state.contacts.length, 1); assert.equal(f.state.invites.size, 1);
});
test('failed or uncertain Graph delivery preserves created records for explicit resend', async () => {
  const f = fixture(); f.state.mailFailure = true;
  const first = await f.execute(input());
  assert.equal(first.emailStatus, 'failed_or_unknown'); assert.equal(f.state.contacts.length, 1);
  f.state.mailFailure = false;
  const second = await f.execute({ action: 'resend', contactId: first.contact.contactId, invitationId: first.invitation.id });
  assert.equal(second.emailStatus, 'accepted'); assert.equal(second.invitation.id, first.invitation.id);
  assert.equal(f.state.commits, 1); assert.equal(f.state.sends, 2);
});
test('duplicate active/inactive emails, inactive companies and existing identities fail closed', async () => {
  const f = fixture();
  const contact = { contactId: id(6), firstName: 'Existing', lastName: 'Person', email: input().email, companyId: id(3), companyName: 'Company', active: true, phone: '' };
  f.state.contacts = [contact, { ...contact, contactId: id(7), active: false }];
  await assert.rejects(f.execute(input()), error => error.code === 'duplicate_email');
  f.state.contacts = [contact];
  await assert.rejects(f.execute(input()), error => error.code === 'existing_contact' && error.existingContact.contactId === id(6));
  f.state.identities = 1;
  await assert.rejects(f.execute({ ...input(), existingContactId: id(6) }), error => error.code === 'registered_contact');
  f.state.identities = 0; f.io.getAccount = async () => ({ id: id(3), name: 'Company', active: false });
  await assert.rejects(f.execute({ ...input(), existingContactId: id(6) }), error => error.status === 400);
  assert.equal(f.state.commits, 0);
});
test('explicit reuse preserves Contact identity and rejects a different company', async () => {
  const f = fixture(); f.state.contacts.push({ contactId: id(6), firstName: 'Original', lastName: 'Name', email: input().email, companyId: id(3), companyName: 'Company', active: true, phone: '' });
  const result = await f.execute({ ...input(), existingContactId: id(6) });
  assert.equal(result.contact.firstName, 'Original'); assert.equal(f.state.contacts.length, 1);
  f.state.contacts[0].companyId = id(8);
  await assert.rejects(f.execute({ ...input(), existingContactId: id(6) }), error => error.code === 'company_conflict');
});
test('expiry requires explicit renewal; renewal rotates the code while retaining the invitation', async () => {
  const f = fixture(); const first = await f.execute(input());
  f.state.now += 8 * 86400000;
  const ids = { contactId: first.contact.contactId, invitationId: first.invitation.id };
  await assert.rejects(f.execute({ action: 'resend', ...ids }), error => error.code === 'invitation_expired');
  f.io.newCode = () => 'rotated-code-123456789012345678901234567890';
  const renewed = await f.execute({ action: 'renew', ...ids });
  assert.equal(renewed.invitation.id, first.invitation.id);
  assert.equal(renewed.invitation.status, 'pending');
  assert.ok(f.state.invites.get(first.invitation.id).code.startsWith('rotated'));
});
test('redeemed invitations, changed invitation scope and mismatched IDs cannot send or renew', async () => {
  const f = fixture(); const first = await f.execute(input());
  const ids = { contactId: first.contact.contactId, invitationId: first.invitation.id };
  await assert.rejects(f.execute({ action: 'resend', ...ids, invitationId: id(9) }), error => error.status === 400);
  f.state.invites.get(first.invitation.id).redemptions = 1;
  await assert.rejects(f.execute({ action: 'renew', ...ids }), error => error.code === 'invitation_redeemed');
  f.state.invites.get(first.invitation.id).redemptions = 0;
  f.state.invites.get(first.invitation.id).siteId = id(9);
  await assert.rejects(f.execute({ action: 'resend', ...ids }), error => error.status === 409);
  assert.equal(f.state.sends, 1);
});
test('record IDs are stable per organization/contact/site, not client-controlled GUIDs', () => {
  assert.equal(portalUserRecordId('contact', identity.organization, 'person@example.test'), portalUserRecordId('contact', identity.organization, 'person@example.test'));
  assert.notEqual(portalUserRecordId('contact', identity.organization, 'person@example.test'), portalUserRecordId('contact', 'https://other.example.test', 'person@example.test'));
});
test('a newly linked sign-in identity blocks pending invitation replay, resend and renewal', async () => {
  for (const local of [false, true]) {
    for (const action of ['create', 'resend', 'renew']) {
      const f = fixture(); const first = await f.execute(input());
      if (local) f.state.contacts[0].localIdentity = true; else f.state.identities = 1;
      if (action === 'renew') f.state.now += 8 * 86400000;
      const before = f.state.invites.get(first.invitation.id).etag;
      await assert.rejects(f.execute(action === 'create' ? input() : { action, contactId: first.contact.contactId, invitationId: first.invitation.id }),
        error => error.code === 'registered_contact' && error.existingContact.contactId === first.contact.contactId);
      assert.equal(f.state.sends, 1); assert.equal(f.state.commits, 1);
      assert.equal(f.state.invites.get(first.invitation.id).etag, before);
    }
  }
});
