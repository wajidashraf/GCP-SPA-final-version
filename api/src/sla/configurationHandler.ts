import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import { AuthError, validateToken, type CallerIdentity } from '../auth/validateToken.js';
import { assertBookingPortalMapping } from '../booking/engagementBookingHandler.js';
import { BookingError } from '../dataverse/engagementBooking.js';
import { DataverseError } from '../dataverse/dataverseClient.js';
import { currentPowerPageSiteId, runForPortal } from '../dataverse/dataverseEnv.js';
import { assertSlaEnabledForPortal, SlaServiceError } from './portalScope.js';
import { createConfigurationIo, createConfigurationStore, SlaConfigurationError,
  type ConfigurationIdentity, type ConfigurationIo } from './configurationStore.js';

interface HandlerDependencies {
  authenticate: (authorization: string | null) => Promise<CallerIdentity>;
  assertMapping: (portal: string) => void;
  assertEnabled?: (portal: string) => void;
  runForPortal: <T>(portal: string, callback: () => Promise<T>) => Promise<T>;
  getIdentity: (caller: CallerIdentity) => ConfigurationIdentity;
  createIo: () => ConfigurationIo;
}
const dependencies: HandlerDependencies = {
  authenticate: validateToken, assertMapping: assertBookingPortalMapping, assertEnabled: assertSlaEnabledForPortal, runForPortal,
  getIdentity: caller => ({ contactId: caller.contactId, siteId: currentPowerPageSiteId() ?? '' }),
  createIo: createConfigurationIo,
};
const json = (status: number, body: unknown): HttpResponseInit => ({
  status, jsonBody: body, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

export const createSlaConfigurationHandler = (io: HandlerDependencies = dependencies) =>
  async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const caller = await io.authenticate(request.headers.get('authorization'));
      if (!caller.contactId) throw new AuthError('A validated portal contact is required.', 403);
      io.assertMapping(caller.portalBaseUrl);
      io.assertEnabled?.(caller.portalBaseUrl);
      return await io.runForPortal(caller.portalBaseUrl, async () => {
        const identity = io.getIdentity(caller);
        const store = createConfigurationStore(io.createIo());
        if (request.method === 'GET') return json(200, await store.read(identity));
        if (request.method !== 'POST') return json(405, { ok: false, error: 'Use GET or POST.' });
        let body: unknown;
        try { body = await request.json(); }
        catch { return json(400, { ok: false, error: 'Expected an SLA configuration JSON object.' }); }
        return json(200, await store.write(body, identity));
      });
    } catch (caught) {
      if (caught instanceof AuthError || caught instanceof SlaConfigurationError || caught instanceof BookingError || caught instanceof SlaServiceError) {
        return json(caught.status, { ok: false, error: caught.message });
      }
      // Configuration JSON and contacts never enter diagnostics.
      context.error('SLA configuration service failed', caught instanceof Error ? caught.name : 'Unknown error');
      return json(caught instanceof DataverseError ? 502 : 500, {
        ok: false, error: 'The SLA configuration service is unavailable. Refresh before trying again.',
      });
    }
  };
