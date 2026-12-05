import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import { AuthError, validateToken, type CallerIdentity } from '../auth/validateToken.js';
import { assertBookingPortalMapping } from '../booking/engagementBookingHandler.js';
import { currentPowerPageSiteId, runForPortal } from '../dataverse/dataverseEnv.js';
import { DataverseError } from '../dataverse/dataverseClient.js';
import { createRequestStatusIo, requestStatusAccessFilter } from '../dataverse/requestStatuses.js';
import { readBookingCollection } from '../dataverse/engagementBookingIo.js';
import { getSlaSummary } from './stepEngine.js';
import { loadSlaCalendarVersions } from './configurationStore.js';
import { executeWorkflowAction, WORKFLOW_ACTIONS, type WorkflowAction, type WorkflowIdentity, type WorkflowIo } from './workflowService.js';
import { createWorkflowIo } from './workflowIo.js';
import { assertSlaEnabledForPortal, SlaServiceError } from './portalScope.js';
import { SLA_STEP_KEYS } from './types.js';
import type { SlaCalendars, SlaTrackingDocument } from './types.js';

type Row = Record<string, unknown>;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (status: number, value: unknown): HttpResponseInit => ({ status, jsonBody: value,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export interface SummaryIo {
  now(): string;
  rows(ids: string[], identity: WorkflowIdentity): Promise<Row[]>;
  calendars(versions: string[], siteId: string): Promise<SlaCalendars>;
}

function hasUnresolvedAssignment(document: SlaTrackingDocument): boolean {
  const unresolved = new Set<string>();
  const instances = new Map(document.steps.map(step => [step.instanceId, step.stepKey]));
  for (const event of document.events) {
    for (const key of SLA_STEP_KEYS) {
      if (event.evidence?.[`assignmentUnavailable:${key}`] === true) unresolved.add(key);
      if (event.evidence?.[`workflowClosed:${key}`] === true) unresolved.delete(key);
    }
    // Only matching evidence can resolve a diagnostic; an unrelated event
    // must not hide a stage that never received its required clock.
    for (const id of [...event.startedInstanceIds ?? [], ...event.completeInstanceIds ?? [], ...event.cancelInstanceIds ?? []]) {
      const key = instances.get(id);
      if (key) unresolved.delete(key);
    }
  }
  return unresolved.size > 0;
}

export const readSlaSummaries = async (rawIds: unknown, identity: WorkflowIdentity, io: SummaryIo) => {
  if (!GUID.test(identity.contactId) || !GUID.test(identity.siteId)) throw new SlaServiceError('A validated contact and site are required.', 403);
  if (!Array.isArray(rawIds) || rawIds.length > 100 || rawIds.some(id => typeof id !== 'string' || !GUID.test(id))) throw new SlaServiceError('Provide at most 100 valid request GUID identifiers.');
  const ids = [...new Set((rawIds as string[]).map(id => id.toLowerCase()))];
  const serverNow = io.now();
  const rows = ids.length ? await io.rows(ids, identity) : [];
  const requests = await Promise.all(rows.map(async row => {
    const requestId = String(row.gcp_requestid ?? '').toLowerCase();
    if (!ids.includes(requestId)) throw new SlaServiceError('The SLA read returned an unexpected request.', 502);
    const empty = { requestId, active: [] as unknown[], history: [] as unknown[], historicalBreachCount: 0 };
    if (row.gcp_slatrackingjson == null || row.gcp_slatrackingjson === '') return { ...empty, trackingState: 'not_tracked' };
    try {
      const document = JSON.parse(String(row.gcp_slatrackingjson)) as SlaTrackingDocument;
      if (document.schemaVersion !== 1 || document.siteId !== identity.siteId || document.requestId !== requestId || !Array.isArray(document.steps) || !Array.isArray(document.events)) throw new Error('Invalid SLA identity.');
      const versions = [...new Set(document.steps.map(step => step.calendarVersion))];
      let calendars: SlaCalendars = {};
      try { calendars = await io.calendars(versions, identity.siteId); } catch { /* Summary explicitly marks unavailable metrics. */ }
      const summary = getSlaSummary(document, serverNow, calendars);
      const projected = summary.steps.map(item => {
        const step = document.steps.find(entry => entry.instanceId === item.instanceId)!;
        return { instanceId: item.instanceId, stepKey: item.stepKey, state: item.status,
          responsibleContactId: step.responsibleContacts.length === 1 ? step.responsibleContacts[0].contactId : undefined,
          responsibleName: step.responsibleContacts.map(contact => contact.displayName || contact.contactId).join(', '),
          startedAt: step.startedAt, dueAt: step.dueAt, completedAt: step.completedAt,
          completedLate: step.outcome === 'completed_late',
          actualBusinessHours: item.metrics ? item.metrics.actualBusinessMinutes / 60 : undefined,
          exceededBusinessHours: item.metrics ? item.metrics.exceededBusinessMinutes / 60 : undefined,
          breached: step.status === 'active' && Date.parse(serverNow) > Date.parse(step.dueAt),
          metricsUnavailable: Boolean(item.unavailableReason),
        };
      });
      const assignmentUnavailable = hasUnresolvedAssignment(document);
      return { ...empty, trackingState: summary.unavailableCount || assignmentUnavailable ? 'unavailable' : 'tracked',
        active: projected.filter(step => step.state === 'active'), history: projected.filter(step => step.state !== 'active'),
        historicalBreachCount: document.steps.filter(step => step.everBreached || step.outcome === 'completed_late').length };
    } catch { return { ...empty, trackingState: 'unavailable', error: 'SLA tracking requires reconciliation.' }; }
  }));
  return { ok: true as const, serverNow, requests };
};

export const createSummaryIo = (): SummaryIo => ({
  now: () => new Date().toISOString(),
  rows: async (ids, identity) => {
    const accessIo = createRequestStatusIo();
    const access = await accessIo.getAccess(identity.contactId, identity.siteId);
    const filter = requestStatusAccessFilter({ ...identity, dataverseUrl: 'pinned' }, access);
    if (filter === null) return [];
    const selected = ids.map(id => `gcp_requestid eq ${id}`).join(' or ');
    return readBookingCollection(`gcp_requests?$select=gcp_requestid,gcp_slatrackingjson&$filter=${encodeURIComponent(`(${selected})${filter ? ` and (${filter})` : ''}`)}`);
  },
  calendars: async (versions, siteId) => Object.fromEntries(await loadSlaCalendarVersions(siteId, versions)),
});

interface Dependencies {
  authenticate(authorization: string | null): Promise<CallerIdentity>;
  assertMapping(portal: string): void;
  assertEnabled(portal: string): void;
  runForPortal<T>(portal: string, action: () => Promise<T>): Promise<T>;
  identity(caller: CallerIdentity): WorkflowIdentity;
  createIo(): WorkflowIo;
}
const defaults: Dependencies = {
  authenticate: validateToken, assertMapping: assertBookingPortalMapping, assertEnabled: assertSlaEnabledForPortal, runForPortal,
  identity: caller => ({ contactId: caller.contactId.toLowerCase(), siteId: (currentPowerPageSiteId() ?? '').toLowerCase() }), createIo: createWorkflowIo,
};

const failure = (error: unknown, context: InvocationContext): HttpResponseInit => {
  if (error instanceof AuthError || error instanceof SlaServiceError) return json(error.status, { ok: false, error: error.message });
  if (error instanceof DataverseError) return json([409, 412].includes(error.status) ? 409 : 502, { ok: false, error: 'The workflow changed or could not be confirmed. Reload before retrying.' });
  const status = (error as { status?: number })?.status;
  if (status && status >= 400 && status <= 503) return json(status, { ok: false, error: error instanceof Error ? error.message : 'Action unavailable.' });
  if (error instanceof Error && error.name === 'Error') return json(400, { ok: false, error: error.message });
  context.error('SLA workflow failed', error instanceof Error ? error.name : 'Unknown error');
  return json(500, { ok: false, error: 'The SLA service is unavailable.' });
};

export const createRequestActionHandler = (dependencies: Dependencies = defaults) =>
  async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const caller = await dependencies.authenticate(request.headers.get('authorization'));
      dependencies.assertMapping(caller.portalBaseUrl); dependencies.assertEnabled(caller.portalBaseUrl);
      if (request.method !== 'POST') throw new SlaServiceError('Use POST.', 405);
      const body = await request.json() as Record<string, unknown>;
      if (!body || Object.keys(body).some(key => !['requestId', 'action', 'input'].includes(key)) ||
          typeof body.requestId !== 'string' || !GUID.test(body.requestId) || !WORKFLOW_ACTIONS.includes(body.action as WorkflowAction) ||
          String(body.action).startsWith('booking_') || !body.input || typeof body.input !== 'object' || Array.isArray(body.input)) throw new SlaServiceError('Provide a supported request action and validated input.');
      return await dependencies.runForPortal(caller.portalBaseUrl, async () => {
        const requestId = (body.requestId as string).toLowerCase();
        const result = await executeWorkflowAction(requestId, body.action as WorkflowAction,
          body.input as Parameters<typeof executeWorkflowAction>[2], dependencies.identity(caller), dependencies.createIo());
        return json(200, { ok: true, requestId, signatureId: result.signature?.id, duplicate: result.duplicate });
      });
    } catch (error) { return failure(error, context); }
  };

export const createRequestSlaHandler = () => async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
  try {
    const caller = await defaults.authenticate(request.headers.get('authorization'));
    defaults.assertMapping(caller.portalBaseUrl); defaults.assertEnabled(caller.portalBaseUrl);
    const body = await request.json() as { requestIds?: unknown };
    return await runForPortal(caller.portalBaseUrl, async () => json(200,
      await readSlaSummaries(body.requestIds, defaults.identity(caller), createSummaryIo())));
  } catch (error) { return failure(error, context); }
};
