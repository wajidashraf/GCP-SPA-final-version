import { app, type InvocationContext, type Timer } from '@azure/functions';
import { runForPortal } from '../dataverse/dataverseEnv.js';
import { configuredSlaSites } from '../sla/portalScope.js';
import { createSlaNotificationRuntime } from '../sla/notificationRuntime.js';
import { runSlaMonitor, type SlaMonitorOptions, type SlaMonitorResult } from '../sla/slaMonitor.js';

export interface SlaSweepDependencies {
  sites?: typeof configuredSlaSites;
  runForPortal?: typeof runForPortal;
  runtime?: typeof createSlaNotificationRuntime;
  options?: SlaMonitorOptions;
}

/** The timer has no portal session; only the explicit enabled registry grants context. */
export async function runSlaSweep(context: Pick<InvocationContext, 'log' | 'warn' | 'error'>, dependencies: SlaSweepDependencies = {}): Promise<SlaMonitorResult[]> {
  const sites = (dependencies.sites ?? configuredSlaSites)();
  const results: SlaMonitorResult[] = [];
  for (const site of sites) {
    try {
      const result = await (dependencies.runForPortal ?? runForPortal)(site.portalBaseUrl, async () => {
        const runtime = (dependencies.runtime ?? createSlaNotificationRuntime)(site.portalBaseUrl);
        const options = { maxDurationMs: Math.max(1000, Math.floor(240_000 / Math.max(sites.length, 1))), ...dependencies.options };
        return runSlaMonitor([site], { forSite: () => runtime.io, listRequestIds: (_site, cursor, size) => runtime.listRequestIds(cursor, size), processRequest: id => runtime.processRequest(id), getCheckpoint: () => runtime.getCheckpoint(), saveCheckpoint: (_site, etag, document) => runtime.saveCheckpoint(etag, document) }, options);
      });
      results.push(result);
      if (result.failed || result.sitesFailed || result.truncatedSites || result.notifications.unknown || result.notifications.failed) context.warn('SLA sweep requires attention.', result);
      else context.log('SLA sweep completed.', result);
    } catch {
      context.error('SLA sweep site evaluation failed.');
      results.push({ processed: 0, failed: 0, sitesFailed: 1, truncatedSites: 0, notifications: { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 } });
    }
  }
  return results;
}

app.timer('slaSweep', {
  schedule: '0 */5 * * * *',
  useMonitor: true,
  runOnStartup: false,
  handler: async (_timer: Timer, context: InvocationContext) => { await runSlaSweep(context); },
});
