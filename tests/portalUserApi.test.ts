import assert from 'node:assert/strict';
import test from 'node:test';
import { createPortalUserClient, getInvitationMailMessage, PortalUserApiError } from '../src/shared/portalUserApi.ts';

const contact = { contactId: 'contact-one', firstName: 'A', lastName: 'Person', fullName: 'A Person', email: 'person@example.com', phone: '', parentAccountId: 'company-one', parentAccountName: 'Company' };
const input = { action: 'create' as const, firstName: 'A', lastName: 'Person', email: contact.email, companyId: 'company-one', roleIds: ['role-one'] };
const result = { ok: true as const, contact, invitation: { id: 'invitation-one', status: 'pending' as const, expiresAt: '2026-11-12T10:00:00Z', roles: [{ id: 'role-one', name: 'Requestor' }] }, emailStatus: 'failed_or_unknown' as const, message: 'Invitation prepared' };

test('uses portal bearer authentication and preserves a saved invitation with an uncertain mail result', async () => {
  const call = createPortalUserClient({ baseUrl: 'https://functions.example', getToken: async () => 'portal-token', fetch: async (url, init) => {
    assert.equal(url, 'https://functions.example/api/portalUsers');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer portal-token');
    assert.deepEqual(JSON.parse(String(init?.body)), input);
    return Response.json(result);
  } });
  assert.deepEqual(await call(input), result);
});

test('does not automatically replay an uncertain create or resend', async () => {
  let attempts = 0;
  const call = createPortalUserClient({ baseUrl: 'https://functions.example', getToken: async () => 'token', fetch: async () => { attempts++; throw new Error('Network lost'); } });
  await assert.rejects(call(input), /Network lost/);
  assert.equal(attempts, 1);
  await assert.rejects(call({ action: 'resend', contactId: contact.contactId, invitationId: result.invitation.id }), /Network lost/);
  assert.equal(attempts, 2);
});

test('invokes browser fetch with its global receiver rather than the options object', async () => {
  const call = createPortalUserClient({ baseUrl: 'https://functions.example', getToken: async () => 'token', fetch: async function (this: unknown) {
    assert.equal(this, globalThis, 'Window.fetch rejects a plain options-object receiver');
    return Response.json(result);
  } });
  assert.deepEqual(await call(input), result);
});

test('retains the conflict code and existing contact for explicit reuse', async () => {
  const call = createPortalUserClient({ baseUrl: 'https://functions.example', getToken: async () => 'token', fetch: async () => Response.json({ ok: false, error: 'Use the existing contact', code: 'existing_contact', existingContact: contact }, { status: 409 }) });
  await assert.rejects(call(input), error => {
    assert.ok(error instanceof PortalUserApiError);
    assert.equal(error.code, 'existing_contact');
    assert.deepEqual(error.existingContact, contact);
    return true;
  });
});

test('preserves the existing user from resend and renew conflicts for the role editor', async () => {
  for (const action of ['resend', 'renew'] as const) {
    for (const code of ['registered_contact', 'invitation_redeemed']) {
      const call = createPortalUserClient({ baseUrl: 'https://functions.example', getToken: async () => 'token', fetch: async () => Response.json({ ok: false, error: 'Manage the existing user', code, existingContact: contact }, { status: 409 }) });
      await assert.rejects(call({ action, contactId: contact.contactId, invitationId: result.invitation.id }), error => {
        assert.ok(error instanceof PortalUserApiError);
        assert.equal(error.code, code);
        assert.deepEqual(error.existingContact, contact);
        return true;
      });
    }
  }
});

test('mail wording never interprets Graph acceptance as delivery or durable send history', () => {
  assert.match(getInvitationMailMessage('accepted'), /accepted.*delivery.*not confirmed/i);
  assert.match(getInvitationMailMessage('failed_or_unknown'), /not confirmed.*resend/i);
  assert.match(getInvitationMailMessage('not_sent'), /not sent.*this action/i);
});
