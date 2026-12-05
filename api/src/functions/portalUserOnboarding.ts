import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { validateToken, AuthError, type CallerIdentity } from '../auth/validateToken.js';
import { assertBookingPortalMapping } from '../booking/engagementBookingHandler.js';
import { runForPortal, currentDataverseUrl, currentPowerPageSiteId } from '../dataverse/dataverseEnv.js';
import { DataverseError } from '../dataverse/dataverseClient.js';
import { createPortalUserIo, portalInvitationUrl } from '../portalUsers/dataverseIo.js';
import { createPortalUserService, PortalUserError, type PortalUserIo } from '../portalUsers/service.js';

const json = (status: number, jsonBody: unknown): HttpResponseInit => ({ status, jsonBody, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
export const assertPortalUserOnboardingEnabled = (portal: string): void => {
  const origin = new URL(portal).origin.toLowerCase();
  const allowed = (process.env.PORTAL_USER_ONBOARDING_ENABLED_PORTALS ?? '').split(',').map(value => value.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean);
  if (!allowed.includes(origin)) throw new PortalUserError('Portal user invitations are unavailable on this site.', 404, 'unavailable');
  // Fail before saving a Contact when the native redemption route is not configured.
  try { portalInvitationUrl(origin, 'configuration-validation'); }
  catch { throw new PortalUserError('Portal invitation registration is not configured. Contact the site administrator.', 503, 'unavailable'); }
};
type Dependencies = {
  authenticate: (authorization: string | null) => Promise<CallerIdentity>;
  assertMapping: (portal: string) => void;
  assertEnabled: (portal: string) => void;
  run: <T>(portal: string, callback: () => Promise<T>) => Promise<T>;
  siteId: () => string | undefined;
  organization: () => string | undefined;
  io: () => PortalUserIo;
};
const defaults: Dependencies = { authenticate: validateToken, assertMapping: assertBookingPortalMapping, assertEnabled: assertPortalUserOnboardingEnabled, run: runForPortal, siteId: currentPowerPageSiteId, organization: currentDataverseUrl, io: createPortalUserIo };

export const createPortalUserHandler = (dependencies: Dependencies = defaults) => async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
  try {
    const caller = await dependencies.authenticate(request.headers.get('authorization'));
    if (!caller.contactId) throw new AuthError('A signed-in portal Contact is required.', 403);
    dependencies.assertMapping(caller.portalBaseUrl);
    dependencies.assertEnabled(caller.portalBaseUrl);
    return await dependencies.run(caller.portalBaseUrl, async () => {
      if (request.method !== 'POST') return json(405, { ok: false, error: 'Use POST.' });
      let body: unknown;
      try { body = await request.json(); } catch { return json(400, { ok: false, error: 'Expected a portal user JSON object.' }); }
      const siteId = dependencies.siteId(), organization = dependencies.organization();
      if (!siteId || !organization) throw new AuthError('Portal environment mapping is unavailable.', 403);
      const result = await createPortalUserService(dependencies.io()).execute(body, { contactId: caller.contactId, siteId, organization, portalOrigin: new URL(caller.portalBaseUrl).origin });
      context.log('Portal user invitation operation', { actorContactId: caller.contactId, contactId: result.contact.contactId, invitationId: result.invitation.id, emailStatus: result.emailStatus });
      return json(result.emailStatus === 'failed_or_unknown' ? 202 : 200, result);
    });
  } catch (error) {
    if (error instanceof AuthError) return json(error.status, { ok: false, error: error.message });
    if (error instanceof PortalUserError) return json(error.status, { ok: false, error: error.message, code: error.code, ...(error.existingContact ? { existingContact: error.existingContact } : {}) });
    // Native error bodies can contain field values or invitation codes. Never log/return them.
    context.error('Portal user operation could not be confirmed', { kind: error instanceof DataverseError ? 'dataverse' : 'unexpected', status: error instanceof DataverseError ? error.status : 500 });
    return json(502, { ok: false, code: 'upstream_unconfirmed', error: 'The operation could not be confirmed. Reload and review the saved Contact/invitation before retrying.' });
  }
};

app.http('portalUserOnboarding', { methods: ['POST'], authLevel: 'anonymous', route: 'portalUsers', handler: createPortalUserHandler() });
