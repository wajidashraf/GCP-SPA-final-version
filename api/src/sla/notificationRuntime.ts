import { dvGet, dataverseUrl } from '../dataverse/dataverseClient.js';
import { currentDataverseUrl, currentPowerPageSiteId } from '../dataverse/dataverseEnv.js';
import { assertGuid } from '../dataverse/webRoles.js';
import { createLifecycleNotificationIo, processLifecycleNotifications, sendSlaTemplateNotification, slaActionInstructions, type LifecycleEmailDependencies, type SlaLifecycleNotificationIo } from './lifecycleNotifications.js';
import { processRequestNotifications, SlaNotificationSendError, type SlaNotificationResult } from './notificationOutbox.js';
import { assertSlaEnabledForPortal } from './portalScope.js';
import { resolveCurrentSlaContacts } from './workflowIo.js';
import type { SlaContactSnapshot, SlaNotification, SlaStepInstance, SlaStepKey, SlaTrackingDocument } from './types.js';
import { createHash } from 'node:crypto';
import { executeChangeSet } from '../dataverse/dataverseBatch.js';
import type { SlaSweepCheckpoint } from './slaMonitor.js';

export async function sendSlaDeadlineNotification(notice: SlaNotification, step: SlaStepInstance, contact: SlaContactSnapshot, document: SlaTrackingDocument, spaBaseUrl: string, dependencies: LifecycleEmailDependencies = {}): Promise<void> {
  if (notice.kind === 'lifecycle' || notice.instanceId !== step.instanceId || notice.deadlineRevision !== step.deadlineRevision || notice.dueAt !== step.dueAt) throw new SlaNotificationSendError('deadline_obsolete', { certainty: 'rejected' });
  return sendSlaTemplateNotification({ ...notice, eventKey: notice.kind === 'reminder' ? 'sla_reminder' : 'sla_breached', audience: 'responsible', payload: slaActionInstructions(step.stepKey, notice.dueAt) }, contact, document, spaBaseUrl, dependencies);
}

/** Dataverse next links cannot select another collection or route to another org. */
export function slaRequestPagePath(cursor: string, apiBase: string): string {
  const base = new URL(apiBase.endsWith('/') ? apiBase : `${apiBase}/`);
  const page = new URL(cursor, base);
  if (page.origin !== base.origin || page.pathname !== `${base.pathname}gcp_requests` || page.username || page.password || page.hash) throw new Error('sla_monitor_invalid_cursor');
  return `${page.pathname.slice(base.pathname.length)}${page.search}`;
}

export interface SlaNotificationRuntimeDependencies {
  get?: typeof dvGet;
  apiBase?: () => string;
  siteId?: () => string | undefined;
  dataverseOrg?: () => string | undefined;
  lifecycleIo?: SlaLifecycleNotificationIo;
  resolveContacts?: (key: SlaStepKey, requestId: string) => Promise<SlaContactSnapshot[]>;
  email?: LifecycleEmailDependencies;
  transact?: typeof executeChangeSet;
}

export function sweepCheckpointId(siteId: string): string {
  assertGuid(siteId, 'site ID');
  const bytes = createHash('sha256').update(`gcp-nexus-sla-sweep-checkpoint-v1:${siteId.toLowerCase()}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50; bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Build only inside runForPortal for an explicitly enabled registry entry. */
export function createSlaNotificationRuntime(portalBaseUrl: string, dependencies: SlaNotificationRuntimeDependencies = {}) {
  assertSlaEnabledForPortal(portalBaseUrl);
  const siteId = (dependencies.siteId ?? currentPowerPageSiteId)();
  if (!siteId || !(dependencies.dataverseOrg ?? currentDataverseUrl)()) throw new Error('sla_monitor_context_required');
  const resolve = dependencies.resolveContacts ?? resolveCurrentSlaContacts;
  const lifecycle = dependencies.lifecycleIo ?? createLifecycleNotificationIo(portalBaseUrl, resolve);
  if (lifecycle.expectedSiteId !== siteId) throw new Error('sla_monitor_scope_mismatch');
  const io: SlaLifecycleNotificationIo = {
    ...lifecycle,
    resolveContacts: async (step, requestId) => {
      const contacts = await resolve(step.stepKey, requestId);
      if (!['prepare_signature', 'confirm_signature'].includes(step.stepKey)) return contacts;
      const assigned = new Set(step.responsibleContacts.map(contact => contact.contactId.toLowerCase()));
      return contacts.filter(contact => assigned.has(contact.contactId.toLowerCase()));
    },
    send: (notice, step, contact, document) => sendSlaDeadlineNotification(notice, step, contact, document, portalBaseUrl, dependencies.email),
  };
  const get = dependencies.get ?? dvGet;
  const apiBase = dependencies.apiBase ?? (() => dataverseUrl(''));
  const validateCheckpoint = (document: SlaSweepCheckpoint) => {
    if (!document || document.schemaVersion !== 1 || document.siteId !== siteId || (document.cursor !== null && typeof document.cursor !== 'string') || !Array.isArray(document.processedRequestIds) || document.processedRequestIds.length > 5000 || typeof document.updatedAt !== 'string' || !Number.isFinite(Date.parse(document.updatedAt))) throw new Error('sla_monitor_checkpoint_invalid');
    document.processedRequestIds.forEach(id => assertGuid(id, 'request ID'));
    if (document.cursor !== null) slaRequestPagePath(document.cursor, apiBase());
  };
  const getCheckpoint = async (): Promise<{ etag: string | null; document: SlaSweepCheckpoint }> => {
    const id = sweepCheckpointId(siteId);
    let row: Record<string, unknown>;
    try { row = await get(`gcp_slaconfigurations(${id})?$select=gcp_slaconfigurationid,gcp_scopekey,gcp_configurationtype,gcp_version,gcp_publicationstatus,gcp_configurationjson`); }
    catch (error) {
      const status = (error as { status?: number; statusCode?: number })?.status ?? (error as { statusCode?: number })?.statusCode;
      if (status !== 404) throw error;
      return { etag: null, document: { schemaVersion: 1, siteId, cursor: null, processedRequestIds: [], updatedAt: io.now() } };
    }
    if (row.gcp_slaconfigurationid !== id || row.gcp_scopekey !== `sweep:${siteId}` || row.gcp_configurationtype !== 'sweep-checkpoint' || row.gcp_version !== 0 || row.gcp_publicationstatus !== 'Draft' || typeof row.gcp_configurationjson !== 'string' || typeof row['@odata.etag'] !== 'string' || !/^W\/"[^"\r\n]+"$/.test(row['@odata.etag'])) throw new Error('sla_monitor_checkpoint_integrity');
    const document = JSON.parse(row.gcp_configurationjson) as SlaSweepCheckpoint;
    validateCheckpoint(document);
    return { etag: row['@odata.etag'], document };
  };
  let concurrency: Promise<void> | undefined;
  return {
    io,
    getCheckpoint,
    saveCheckpoint: async (expectedEtag: string | null, document: SlaSweepCheckpoint): Promise<string> => {
      validateCheckpoint(document);
      if (expectedEtag !== null && !/^W\/"[^"\r\n]+"$/.test(expectedEtag)) throw new Error('sla_monitor_checkpoint_etag');
      concurrency ??= (async () => {
        const metadata = await get<{ EntitySetName?: string; PrimaryIdAttribute?: string; IsOptimisticConcurrencyEnabled?: boolean }>("EntityDefinitions(LogicalName='gcp_slaconfiguration')?$select=EntitySetName,PrimaryIdAttribute,IsOptimisticConcurrencyEnabled");
        if (metadata.EntitySetName !== 'gcp_slaconfigurations' || metadata.PrimaryIdAttribute !== 'gcp_slaconfigurationid' || metadata.IsOptimisticConcurrencyEnabled !== true) throw new Error('sla_monitor_checkpoint_concurrency');
      })();
      await concurrency;
      const id = sweepCheckpointId(siteId);
      await (dependencies.transact ?? executeChangeSet)([{ method: 'PATCH', path: `gcp_slaconfigurations(${id})`, headers: expectedEtag === null ? { 'If-None-Match': '*' } : { 'If-Match': expectedEtag }, body: { gcp_name: 'SLA sweep checkpoint', gcp_scopekey: `sweep:${siteId}`, gcp_configurationtype: 'sweep-checkpoint', gcp_version: 0, gcp_publicationstatus: 'Draft', gcp_configurationjson: JSON.stringify(document), gcp_publishedon: null } }]);
      const saved = await getCheckpoint();
      if (!saved.etag || JSON.stringify(saved.document) !== JSON.stringify(document)) throw new Error('sla_monitor_checkpoint_changed');
      return saved.etag;
    },
    listRequestIds: async (cursor?: string, pageSize = 100): Promise<{ requestIds: string[]; nextCursor?: string }> => {
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 5000) throw new Error('sla_monitor_invalid_page_size');
      // No status filter: completed requests may still carry accepted/unknown/pending lifecycle work.
      const path = cursor ? slaRequestPagePath(cursor, apiBase()) : 'gcp_requests?$select=gcp_requestid,gcp_slatrackingjson&$filter=gcp_slatrackingjson ne null&$orderby=gcp_requestid asc';
      const page = await get<{ value: { gcp_requestid?: string; gcp_slatrackingjson?: unknown }[]; '@odata.nextLink'?: string }>(path, { Prefer: `odata.maxpagesize=${pageSize}` });
      if (!Array.isArray(page.value)) throw new Error('sla_monitor_invalid_response');
      const requestIds = page.value.flatMap(row => {
        assertGuid(row.gcp_requestid ?? '', 'request ID');
        if (row.gcp_slatrackingjson == null || row.gcp_slatrackingjson === '') return [];
        try {
          if (typeof row.gcp_slatrackingjson === 'string') {
            const document = JSON.parse(row.gcp_slatrackingjson) as SlaTrackingDocument | null;
            if (document && typeof document.siteId === 'string' && document.siteId.trim() && document.siteId !== siteId) return [];
          }
        } catch {
          // Per-request reads reject corrupt tracking before any send. Let the
          // monitor count that failure and advance past it instead of starving a page.
        }
        return [row.gcp_requestid!.toLowerCase()];
      });
      if (page['@odata.nextLink']) slaRequestPagePath(page['@odata.nextLink'], apiBase());
      return { requestIds, ...(page['@odata.nextLink'] ? { nextCursor: page['@odata.nextLink'] } : {}) };
    },
    processRequest: async (requestId: string): Promise<SlaNotificationResult> => {
      const totals: SlaNotificationResult = { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 };
      let failed = false;
      // Each queue still gets a recovery attempt when the other queue fails.
      for (const process of [processRequestNotifications, processLifecycleNotifications]) {
        try {
          const result = await process(requestId, io);
          for (const key of Object.keys(result) as (keyof SlaNotificationResult)[]) totals[key] += result[key];
        } catch { failed = true; }
      }
      if (failed) throw new Error('sla_monitor_request_evaluation_failed');
      return totals;
    },
  };
}
