import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpRequest, InvocationContext } from '@azure/functions';
import { createPortalUserHandler, assertPortalUserOnboardingEnabled } from '../dist/src/functions/portalUserOnboarding.js';
import { portalInvitationUrl } from '../dist/src/portalUsers/dataverseIo.js';
import { AuthError } from '../dist/src/auth/validateToken.js';

const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const request = () => new HttpRequest({ method: 'POST', url: 'https://function.example.test/api/portalUsers', body: { string: JSON.stringify({ action: 'create' }) } });
const fixture = () => {
  const state = { ioCreated: 0, targetReads: 0 };
  const dependencies = {
    authenticate: async () => ({ contactId: id(1), portalBaseUrl: 'https://dev.example.test', upn: '', oid: '', scopes: [] }),
    assertMapping: () => {}, assertEnabled: () => {}, run: async (_portal, callback) => callback(),
    siteId: () => id(2), organization: () => 'https://org.example.test',
    io: () => { state.ioCreated++; return { isAdmin: async () => false, findContacts: async () => { state.targetReads++; return []; } }; },
  };
  return { state, dependencies, context: new InvocationContext() };
};
test('onboarding handler denies unauthenticated and non-admin requests before target reads', async () => {
  const f = fixture(); f.dependencies.authenticate = async () => { throw new AuthError('Sign in required'); };
  assert.equal((await createPortalUserHandler(f.dependencies)(request(), f.context)).status, 401);
  assert.equal(f.state.ioCreated, 0);
  f.dependencies.authenticate = async () => ({ contactId: id(1), portalBaseUrl: 'https://dev.example.test' });
  assert.equal((await createPortalUserHandler(f.dependencies)(request(), f.context)).status, 403);
  assert.equal(f.state.targetReads, 0);
});
test('onboarding handler requires explicit enabled portal and exact environment/site mapping', async () => {
  const f = fixture();
  f.dependencies.assertEnabled = () => { throw new AuthError('Feature unavailable', 404); };
  assert.equal((await createPortalUserHandler(f.dependencies)(request(), f.context)).status, 404);
  assert.equal(f.state.ioCreated, 0);
  f.dependencies.assertEnabled = () => {}; f.dependencies.siteId = () => undefined;
  assert.equal((await createPortalUserHandler(f.dependencies)(request(), f.context)).status, 403);
  assert.equal(f.state.ioCreated, 0);
});
test('feature activation is off by default and does not implicitly activate production', () => {
  const before = process.env.PORTAL_USER_ONBOARDING_ENABLED_PORTALS;
  const pathBefore = process.env.PORTAL_USER_INVITATION_PATH;
  try {
    delete process.env.PORTAL_USER_ONBOARDING_ENABLED_PORTALS;
    assert.throws(() => assertPortalUserOnboardingEnabled('https://dev.example.test'), error => error.status === 404);
    process.env.PORTAL_USER_ONBOARDING_ENABLED_PORTALS = 'https://dev.example.test';
    delete process.env.PORTAL_USER_INVITATION_PATH;
    assert.throws(() => assertPortalUserOnboardingEnabled('https://dev.example.test'), error => error.status === 503);
    process.env.PORTAL_USER_INVITATION_PATH = '/register/';
    assert.doesNotThrow(() => assertPortalUserOnboardingEnabled('https://dev.example.test'));
    assert.throws(() => assertPortalUserOnboardingEnabled('https://prod.example.test'), error => error.status === 404);
    assert.throws(() => assertPortalUserOnboardingEnabled('https://dev.example.test.attacker.test'), error => error.status === 404);
  } finally {
    if (before === undefined) delete process.env.PORTAL_USER_ONBOARDING_ENABLED_PORTALS; else process.env.PORTAL_USER_ONBOARDING_ENABLED_PORTALS = before;
    if (pathBefore === undefined) delete process.env.PORTAL_USER_INVITATION_PATH; else process.env.PORTAL_USER_INVITATION_PATH = pathBefore;
  }
});
test('native invitation URLs stay on the issuing portal and use only a verified server route', () => {
  const before = process.env.PORTAL_USER_INVITATION_PATH;
  try {
    delete process.env.PORTAL_USER_INVITATION_PATH;
    assert.throws(() => portalInvitationUrl('https://dev.example.test', 'private-code'));
    process.env.PORTAL_USER_INVITATION_PATH = '/register/';
    const url = new URL(portalInvitationUrl('https://dev.example.test', 'private-code'));
    assert.equal(url.origin, 'https://dev.example.test'); assert.equal(url.pathname, '/register/'); assert.equal(url.searchParams.get('invitation'), 'private-code');
    process.env.PORTAL_USER_INVITATION_PATH = 'https://attacker.test';
    assert.throws(() => portalInvitationUrl('https://dev.example.test', 'private-code'));
  } finally {
    if (before === undefined) delete process.env.PORTAL_USER_INVITATION_PATH; else process.env.PORTAL_USER_INVITATION_PATH = before;
  }
});
