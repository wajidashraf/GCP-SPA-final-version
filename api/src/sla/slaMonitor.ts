import { processRequestNotifications } from './notificationOutbox';
import type { SlaNotificationIo, SlaNotificationResult } from './notificationOutbox';

export interface SlaMonitorSite {
  siteId: string;
}

export interface SlaSweepCheckpoint {
  schemaVersion: 1;
  siteId: string;
  cursor: string | null;
  processedRequestIds: string[];
  updatedAt: string;
}

export interface SlaMonitorIo<TSite extends SlaMonitorSite = SlaMonitorSite> {
  forSite(site: TSite): Promise<SlaNotificationIo> | SlaNotificationIo;
  /** Include enrolled requests with terminal stages and pending/leased outbox work. */
  listRequestIds(site: TSite, cursor?: string, pageSize?: number): Promise<{ requestIds: string[]; nextCursor?: string }>;
  processRequest?(requestId: string, io: SlaNotificationIo): Promise<SlaNotificationResult>;
  getCheckpoint?(site: TSite): Promise<{ etag: string | null; document: SlaSweepCheckpoint }>;
  saveCheckpoint?(site: TSite, expectedEtag: string | null, document: SlaSweepCheckpoint): Promise<string>;
}

export interface SlaMonitorOptions {
  pageSize?: number;
  maxPagesPerSite?: number;
  maxRequestsPerSite?: number;
  concurrency?: number;
  maxDurationMs?: number;
}

export interface SlaMonitorResult {
  processed: number;
  failed: number;
  sitesFailed: number;
  truncatedSites: number;
  notifications: SlaNotificationResult;
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error('sla_monitor_invalid_limit');
  return value;
}

/** Registry entries supply all site context; there is deliberately no hostname/global fallback. */
export async function runSlaMonitor<TSite extends SlaMonitorSite>(sites: readonly TSite[], io: SlaMonitorIo<TSite>, options: SlaMonitorOptions = {}): Promise<SlaMonitorResult> {
  const pageSize = positiveInteger(options.pageSize, 100, 5000);
  const maxPages = positiveInteger(options.maxPagesPerSite, 100, 10_000);
  const maxRequests = positiveInteger(options.maxRequestsPerSite, 10_000, 1_000_000);
  const concurrency = positiveInteger(options.concurrency, 4, 32);
  const maxDuration = positiveInteger(options.maxDurationMs, 240_000, 3_600_000);
  const started = Date.now();
  const result: SlaMonitorResult = { processed: 0, failed: 0, sitesFailed: 0, truncatedSites: 0, notifications: { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 } };
  const registered = new Set<string>();
  if (Boolean(io.getCheckpoint) !== Boolean(io.saveCheckpoint)) throw new Error('sla_monitor_checkpoint_io_incomplete');
  for (const site of sites) {
    if (!site.siteId || registered.has(site.siteId)) throw new Error('sla_monitor_invalid_registry');
    registered.add(site.siteId);
  }
  for (const site of sites) {
    try {
      const supplied = await io.forSite(site);
      const scoped: SlaNotificationIo = { ...supplied, expectedSiteId: site.siteId };
      const seen = new Set<string>();
      const cursors = new Set<string>();
      const checkpoint = await io.getCheckpoint?.(site);
      let checkpointEtag = checkpoint?.etag ?? null;
      if (checkpoint && (checkpoint.document.schemaVersion !== 1 || checkpoint.document.siteId !== site.siteId || !Array.isArray(checkpoint.document.processedRequestIds))) throw new Error('sla_monitor_invalid_checkpoint');
      let cursor: string | undefined = checkpoint?.document.cursor ?? undefined;
      let processedOnPage = new Set(checkpoint?.document.processedRequestIds ?? []);
      let page = 0;
      do {
        if (Date.now() - started >= maxDuration) { result.truncatedSites++; break; }
        const data = await io.listRequestIds(site, cursor, pageSize);
        if (!Array.isArray(data.requestIds)) throw new Error('sla_monitor_invalid_page');
        const ids = data.requestIds.filter(id => typeof id === 'string' && id && !seen.has(id) && !processedOnPage.has(id));
        const remaining = maxRequests - seen.size;
        const selected = [...new Set(ids)].slice(0, remaining);
        selected.forEach(id => seen.add(id));
        let position = 0;
        let timeLimited = false;
        await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
          while (position < selected.length) {
            if (Date.now() - started >= maxDuration) { timeLimited = true; break; }
            const id = selected[position++];
            try {
              const notifications = await (io.processRequest ?? processRequestNotifications)(id, scoped);
              result.processed++;
              for (const key of Object.keys(notifications) as (keyof SlaNotificationResult)[]) result.notifications[key] += notifications[key];
            } catch {
              // No raw transport error or recipient/request data enters monitoring logs/results.
              result.failed++;
            } finally {
              // A poisoned request must not starve later pages. Retry it when the
              // next complete sweep reaches this page, not during this cycle.
              processedOnPage.add(id);
            }
          }
        }));
        page++;
        const next = data.nextCursor;
        if (next && cursors.has(next)) throw new Error('sla_monitor_repeated_cursor');
        if (next) cursors.add(next);
        const partialPage = timeLimited || selected.length < new Set(ids).size;
        if (io.saveCheckpoint) {
          const document: SlaSweepCheckpoint = { schemaVersion: 1, siteId: site.siteId, cursor: partialPage ? cursor ?? null : next ?? null, processedRequestIds: partialPage ? [...processedOnPage] : [], updatedAt: supplied.now() };
          // A concurrent sweep cannot move this cursor backwards: failed CAS stops this site.
          checkpointEtag = await io.saveCheckpoint(site, checkpointEtag, document);
        }
        if (partialPage || (next && (page >= maxPages || seen.size >= maxRequests))) {
          result.truncatedSites++;
          break;
        }
        cursor = next;
        processedOnPage = new Set();
      } while (cursor);
    } catch {
      result.sitesFailed++;
    }
  }
  return result;
}
