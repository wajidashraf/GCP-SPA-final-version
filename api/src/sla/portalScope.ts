import { getDataverseUrlForPortal, getPowerPageSiteIdForPortal } from '../config.js';
import { assertBookingPortalMapping } from '../booking/engagementBookingHandler.js';

export class SlaServiceError extends Error {
  constructor(message: string, public status = 400) { super(message); this.name = 'SlaServiceError'; }
}

/** Explicit activation prevents a shared Function deployment enabling production
 * before that environment has the approved schema and compatible clients. */
export const isSlaEnabledForPortal = (portal: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  const origin = new URL(portal).origin.toLowerCase();
  return (env.SLA_ENABLED_PORTALS ?? '').split(',').map(value => value.trim()).filter(Boolean)
    .some(value => new URL(value).origin.toLowerCase() === origin);
};

export const assertSlaEnabledForPortal = (portal: string): void => {
  if (!isSlaEnabledForPortal(portal)) throw new SlaServiceError('SLA tracking is not activated for this site.', 503);
};

export const configuredSlaSites = () => {
  const seen = new Set<string>();
  return (process.env.SLA_ENABLED_PORTALS ?? '').split(',').map(value => value.trim()).filter(Boolean).map(portalBaseUrl => {
    const url = new URL(portalBaseUrl);
    if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('Invalid SLA portal registry.');
    assertBookingPortalMapping(url.origin);
    const siteId = getPowerPageSiteIdForPortal(url.origin)!;
    const dataverseUrl = getDataverseUrlForPortal(url.origin);
    const key = `${dataverseUrl.toLowerCase()}|${siteId.toLowerCase()}`;
    if (seen.has(key)) throw new Error('Duplicate SLA site/environment registry entry.');
    seen.add(key);
    return { siteId, portalBaseUrl: url.origin, dataverseUrl };
  });
};
