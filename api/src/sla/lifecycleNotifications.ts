import { createHash } from 'node:crypto';
import { RetryHandlerOptions } from '@microsoft/microsoft-graph-client';
import { dvGet } from '../dataverse/dataverseClient.js';
import { executeChangeSet } from '../dataverse/dataverseBatch.js';
import { currentPowerPageSiteId } from '../dataverse/dataverseEnv.js';
import { assertGuid } from '../dataverse/webRoles.js';
import { getActiveTemplatesForEvent, type EmailTemplateRow } from '../dataverse/emailTemplates.js';
import { getRequestForNotification } from '../dataverse/requests.js';
import { getDefaultTemplatesForEvent } from '../email/defaultTemplates.js';
import { renderEmailHtml, renderSubject, type EmailBlock } from '../email/renderTemplate.js';
import { getEmailConfig } from '../config.js';
import { getGraphClient } from '../sharepoint/graphClient.js';
import { assertSlaEnabledForPortal } from './portalScope.js';
import { processDurableNotificationQueue, SlaNotificationSendError, type SlaNotificationIo, type SlaNotificationResult } from './notificationOutbox.js';
import type { SlaContactSnapshot, SlaNotification, SlaRecordedEvent, SlaStepInstance, SlaStepKey, SlaTrackingDocument } from './types.js';

export type LifecycleContactResolver = (stepKey: SlaStepKey) => Promise<SlaContactSnapshot[]>;
export interface SlaLifecycleNotificationIo extends SlaNotificationIo {
  resolveLifecycleContacts(notification: SlaNotification, document: SlaTrackingDocument, row?: Record<string, unknown>): Promise<SlaContactSnapshot[]>;
  sendLifecycle(notification: SlaNotification, contact: SlaContactSnapshot, document: SlaTrackingDocument): Promise<void>;
}

export class SlaLifecycleAuthorizationError extends Error {
  constructor() { super('sla_lifecycle_event_not_authorized'); this.name = 'SlaLifecycleAuthorizationError'; }
}

const EVENT_KEYS: Record<string, string> = { finalize_submission: 'request_submitted', verify: 'request_verified', resubmit: 'request_resubmitted', review: 'request_reviewed', booking_created: 'engagement_booked' };
const ACTION_LABELS: Record<SlaStepKey, string> = { verifier_approval: 'Verify this request', engagement_booking: 'Select and book an engagement slot', reviewer_approval: 'Review this request and record the review decision', reviewer_rereview: 'Review the corrected request and record the review decision', requester_resubmission: 'Correct the requested details and resubmit this request', prepare_signature: 'Complete your Prepared signature', confirm_signature: 'Complete your Confirmed signature', hoc_acceptance: 'Submit final HOC acceptance', acknowledgement: 'Complete the acknowledgement letter', endorsement: 'Complete the endorsement letter' };
const normalize = (value: unknown): string => typeof value === 'string' ? value.trim().replace(/[{}]/g, '').toLowerCase() : '';
const deduplicate = (contacts: SlaContactSnapshot[]) => [...new Map(contacts.filter(contact => normalize(contact.contactId)).map(contact => [normalize(contact.contactId), contact])).values()];
const eventFor = (document: SlaTrackingDocument, notice: SlaNotification) => document.events.find(event => event.operationId === notice.eventId && EVENT_KEYS[event.type] === notice.eventKey);

export function formatLifecycleDeadline(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('sla_lifecycle_invalid_deadline');
  return `${date.toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur', dateStyle: 'full', timeStyle: 'short' })} (MYT)`;
}

interface AudienceAction { audience: 'requester' | 'verifier' | 'reviewer' | 'working_gcpc'; keys: SlaStepKey[] }

function audiences(event: SlaRecordedEvent, row: Record<string, unknown>): AudienceAction[] {
  switch (event.type) {
    case 'finalize_submission': return [{ audience: 'requester', keys: [] }, { audience: 'verifier', keys: ['verifier_approval'] }];
    case 'verify':
      if (row.gcp_requeststatus === 1) return [];
      return [{ audience: 'requester', keys: row.gcp_requeststatus === 2 ? ['engagement_booking'] : row.gcp_requeststatus === 16 ? ['requester_resubmission'] : [] }];
    case 'resubmit': return [{ audience: 'reviewer', keys: ['reviewer_rereview'] }];
    case 'booking_created': return [{ audience: 'reviewer', keys: ['reviewer_approval'] }];
    case 'review': return [
      { audience: 'requester', keys: row.gcp_requeststatus === 16 ? ['requester_resubmission'] : [] },
      ...(row.gcp_decisioncode === 1 && row.gcp_requeststatus === 5 ? [{ audience: 'working_gcpc' as const, keys: ['prepare_signature', 'confirm_signature'] as SlaStepKey[] }] : []),
    ];
    default: return [];
  }
}

export function slaActionInstructions(key: SlaStepKey | undefined, dueAt?: string): Record<string, string> {
  const action = key ? ACTION_LABELS[key] ?? 'Complete the pending action' : '';
  const due = dueAt ? formatLifecycleDeadline(dueAt) : '';
  return { slaAction: action, slaDueAt: due, slaDueAtIso: dueAt ?? '', slaInstruction: action ? `${action}${due ? ` by ${due}` : ''}.` : '' };
}

const instruction = slaActionInstructions;

/** Append intents before the workflow's conditional atomic parent write. No mail is sent here. */
export async function prepareLifecycleNotifications(document: SlaTrackingDocument, requestRow: Record<string, unknown>, resolveContacts: LifecycleContactResolver, options: { eventId?: string; audience?: string } = {}): Promise<SlaTrackingDocument> {
  const result = structuredClone(document);
  const event = options.eventId ? result.events.find(item => item.operationId === options.eventId) : result.events.at(-1);
  const eventKey = event && EVENT_KEYS[event.type];
  if (!event || !eventKey) return result;
  for (const audience of audiences(event, requestRow)) {
    if (options.audience && options.audience !== audience.audience) continue;
    const keyed: { key?: SlaStepKey; contact: SlaContactSnapshot }[] = [];
    try {
      if (audience.audience === 'requester') {
        for (const contact of await resolveContacts('requester_resubmission')) keyed.push({ key: audience.keys[0], contact });
      } else {
        for (const key of audience.keys) for (const contact of await resolveContacts(key)) keyed.push({ key, contact });
      }
    } catch {
      // Recipient outages must not roll back an otherwise valid workflow action.
      // Persist the audience intent now and expand it using fresh assignments later.
      const id = createHash('sha256').update(JSON.stringify(['lifecycle-audience', result.requestId, event.operationId, audience.audience])).digest('hex');
      if (!result.notifications.some(notice => notice.id === id)) {
        const targets = result.steps.filter(step => audience.keys.includes(step.stepKey) && event.startedInstanceIds.includes(step.instanceId));
        result.notifications.push({ id, kind: 'lifecycle', eventId: event.operationId, eventKey, audience: audience.audience, contactId: '', actionStepKey: audience.keys[0], instanceId: `event:${event.operationId}`, deadlineRevision: 0, dueAt: event.at, status: 'pending', attempts: 0, createdAt: event.at, payload: { ...instruction(audience.keys[0], targets[0]?.dueAt), lifecycleRequestStatus: String(requestRow.gcp_requeststatus ?? ''), lifecycleDecisionCode: String(requestRow.gcp_decisioncode ?? ''), lifecycleActionKeys: JSON.stringify(audience.keys), lifecycleTargets: JSON.stringify(targets.map(step => ({ instanceId: step.instanceId, deadlineRevision: step.deadlineRevision }))), lifecycleRecipientsPending: 'true' } });
      }
      continue;
    }
    // One event/audience/contact intent. A person in both sections receives one notice listing both actions.
    for (const contact of deduplicate(keyed.map(item => item.contact))) {
      const contactId = normalize(contact.contactId);
      if (result.notifications.some(notice => notice.kind === 'lifecycle' && notice.eventId === event.operationId && notice.audience === audience.audience && normalize(notice.contactId) === contactId)) continue;
      const keys = [...new Set(keyed.filter(item => normalize(item.contact.contactId) === contactId).flatMap(item => item.key ? [item.key] : []))];
      const targets = keys.flatMap(key => result.steps.filter(step => step.status === 'active' && step.stepKey === key && event.startedInstanceIds.includes(step.instanceId) && (!['prepare_signature', 'confirm_signature'].includes(key) || step.responsibleContacts.some(person => normalize(person.contactId) === contactId))));
      const primary = targets[0];
      const payload = instruction(keys[0], primary?.dueAt);
      if (keys.length > 1) payload.slaInstruction = keys.map(key => instruction(key, targets.find(step => step.stepKey === key)?.dueAt).slaInstruction).join(' ');
      payload.lifecycleRequestStatus = String(requestRow.gcp_requeststatus ?? '');
      payload.lifecycleDecisionCode = String(requestRow.gcp_decisioncode ?? '');
      payload.lifecycleActionKeys = JSON.stringify(keys);
      payload.lifecycleTargets = JSON.stringify(targets.map(step => ({ instanceId: step.instanceId, deadlineRevision: step.deadlineRevision })));
      if (audience.audience === 'requester' && !keys.length) {
        payload.slaInstruction = event.type === 'verify' && requestRow.gcp_requeststatus === 0 ? 'Your request has been finalized by the verifier. No further action is required.' : event.type === 'finalize_submission' ? 'Your request was submitted and is awaiting verification.' : event.type === 'review' ? 'The review decision has been recorded. Open your request to see the outcome.' : 'Open your request to see the recorded update.';
      }
      const id = createHash('sha256').update(JSON.stringify(['lifecycle', result.requestId, event.operationId, audience.audience, contactId])).digest('hex');
      result.notifications.push({ id, kind: 'lifecycle', eventId: event.operationId, eventKey, audience: audience.audience, contactId, actionStepKey: keys[0], instanceId: targets.length > 1 ? `event:${event.operationId}` : primary?.instanceId ?? `event:${event.operationId}`, deadlineRevision: primary?.deadlineRevision ?? 0, dueAt: primary?.dueAt ?? event.at, payload, status: 'pending', attempts: 0, createdAt: event.at });
    }
  }
  return result;
}

export const appendLifecycleNotifications = prepareLifecycleNotifications;

function actionKeys(notice: SlaNotification): SlaStepKey[] {
  const parsed: unknown = JSON.parse(notice.payload?.lifecycleActionKeys ?? '[]');
  if (!Array.isArray(parsed) || parsed.some(key => typeof key !== 'string' || !Object.hasOwn(ACTION_LABELS, key))) throw new Error('sla_lifecycle_invalid_action');
  return parsed as SlaStepKey[];
}

function unavailable(notice: SlaNotification, document: SlaTrackingDocument, row?: Record<string, unknown>): string | null {
  const event = eventFor(document, notice);
  if (!event || !notice.audience || !notice.payload) return 'event_not_committed';
  const committedRow = { gcp_requeststatus: Number(notice.payload.lifecycleRequestStatus), gcp_decisioncode: Number(notice.payload.lifecycleDecisionCode) };
  if (!audiences(event, committedRow).some(item => item.audience === notice.audience)) return 'audience_not_applicable';
  const keys = actionKeys(notice);
  if (!keys.length) return null;
  if (row) {
    const status = Number(row.gcp_requeststatus);
    const applicable = keys.some(key => key === 'verifier_approval' ? status === 1 : key === 'engagement_booking' ? status === 2 : key === 'reviewer_approval' ? [3, 4].includes(status) : key === 'reviewer_rereview' ? status === 16 && Boolean(row.gcp_lastupdateddate) : key === 'requester_resubmission' ? status === 16 && !row.gcp_lastupdateddate : ['prepare_signature', 'confirm_signature'].includes(key) && status === 5);
    if (!applicable) return 'action_unavailable';
  }
  const targets: { instanceId: string; deadlineRevision: number }[] = JSON.parse(notice.payload.lifecycleTargets ?? '[]');
  if (!Array.isArray(targets)) return 'invalid_target';
  if (targets.length && !targets.some(target => document.steps.some(step => step.instanceId === target.instanceId && step.status === 'active' && step.deadlineRevision === target.deadlineRevision))) return 'action_unavailable';
  return null;
}

/** All recipients are resolved from the current request/site; historical snapshots never become a fallback. */
export async function resolveLifecycleNotificationContacts(notice: SlaNotification, document: SlaTrackingDocument, row: Record<string, unknown> | undefined, resolveContacts: LifecycleContactResolver): Promise<SlaContactSnapshot[]> {
  if (unavailable(notice, document, row)) return [];
  if (notice.audience === 'requester') return deduplicate(await resolveContacts('requester_resubmission'));
  const keys = actionKeys(notice);
  return deduplicate((await Promise.all(keys.map(key => resolveContacts(key)))).flat());
}

export async function processLifecycleNotifications(requestId: string, io: SlaLifecycleNotificationIo, eventId?: string): Promise<SlaNotificationResult> {
  const result: SlaNotificationResult = { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 };
  await resolvePendingAudiences(requestId, io, result, eventId);
  return processDurableNotificationQueue(requestId, io, {
    includes: notice => notice.kind === 'lifecycle' && notice.payload?.lifecycleRecipientsPending !== 'true' && (!eventId || notice.eventId === eventId),
    evaluate: (notice, current) => ({ reason: unavailable(notice, current.document, current.row), eligible: true }),
    resolveContacts: (notice, current) => io.resolveLifecycleContacts(notice, current.document, current.row),
    send: (notice, contact, current) => io.sendLifecycle(notice, contact, current.document),
  }, result);
}

async function resolvePendingAudiences(requestId: string, io: SlaLifecycleNotificationIo, result: SlaNotificationResult, eventId?: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await io.read(requestId);
    if (!current) return;
    if (!current.etag || current.etag === '*' || current.document.requestId !== requestId || (io.expectedSiteId && current.document.siteId !== io.expectedSiteId)) throw new Error('sla_lifecycle_scope_mismatch');
    let document = structuredClone(current.document);
    let changed = false;
    let created = 0;
    let suppressed = 0;
    let failed = 0;
    for (const plan of current.document.notifications) {
      if (plan.kind !== 'lifecycle' || plan.payload?.lifecycleRecipientsPending !== 'true' || plan.status !== 'pending' || (eventId && plan.eventId !== eventId) || (plan.nextAttemptAt && Date.parse(plan.nextAttemptAt) > Date.parse(io.now()))) continue;
      const reason = unavailable(plan, document, current.row);
      const updated = document.notifications.find(notice => notice.id === plan.id)!;
      if (reason) { updated.status = 'suppressed'; updated.suppressionReason = reason; suppressed++; changed = true; continue; }
      updated.attempts++;
      updated.lastAttemptAt = io.now();
      try {
        const keys = plan.audience === 'requester' ? ['requester_resubmission' as const] : actionKeys(plan);
        const contacts = new Map<SlaStepKey, SlaContactSnapshot[]>();
        for (const key of keys) {
          const scoped = { ...plan, payload: { ...plan.payload, lifecycleActionKeys: JSON.stringify([key]) } };
          contacts.set(key, await io.resolveLifecycleContacts(scoped, current.document, current.row));
        }
        const before = document.notifications.length;
        document = await prepareLifecycleNotifications(document, { gcp_requeststatus: Number(plan.payload.lifecycleRequestStatus), gcp_decisioncode: Number(plan.payload.lifecycleDecisionCode) }, async key => contacts.get(key) ?? [], { eventId: plan.eventId, audience: plan.audience });
        const resolved = document.notifications.find(notice => notice.id === plan.id)!;
        resolved.status = 'suppressed';
        resolved.suppressionReason = 'audience_resolved';
        created += document.notifications.length - before;
        suppressed++;
      } catch {
        updated.status = updated.attempts >= 5 ? 'failed' : 'pending';
        updated.errorCode = 'assignment_unavailable';
        updated.nextAttemptAt = new Date(Date.parse(io.now()) + 5 * 60_000).toISOString();
        if (updated.status === 'failed') failed++;
      }
      changed = true;
    }
    if (!changed) return;
    document.revision = current.document.revision + 1;
    document.updatedAt = io.now();
    try {
      await io.write(requestId, current.etag, document);
      result.created += created; result.suppressed += suppressed; result.failed += failed;
      return;
    } catch (error) {
      const status = (error as { status?: number; statusCode?: number })?.status ?? (error as { statusCode?: number })?.statusCode;
      if (status !== 409 && status !== 412) throw error;
      result.conflicts++;
    }
  }
  throw new Error('sla_lifecycle_contention');
}

/** The callback is only a delivery nudge for a server-committed event by this actor. */
export async function dispatchCommittedLifecycleEvent(requestId: string, eventKey: string, actorContactId: string, io: SlaLifecycleNotificationIo): Promise<SlaNotificationResult> {
  const current = await io.read(requestId);
  if (!current || current.document.requestId !== requestId || (io.expectedSiteId && current.document.siteId !== io.expectedSiteId)) throw new SlaLifecycleAuthorizationError();
  const events = current.document.events.filter(event => EVENT_KEYS[event.type] === eventKey && normalize(event.actorContactId) === normalize(actorContactId));
  const event = events.at(-1);
  if (!event || !normalize(actorContactId)) throw new SlaLifecycleAuthorizationError();
  return processLifecycleNotifications(requestId, io, event.operationId);
}

export interface LifecycleEmailDependencies {
  templates?: typeof getActiveTemplatesForEvent;
  requestData?: typeof getRequestForNotification;
  send?: (input: { subject: string; blocks: EmailBlock[]; data: Record<string, string>; recipient: string }) => Promise<void>;
}

async function sendOnce(input: { subject: string; blocks: EmailBlock[]; data: Record<string, string>; recipient: string }): Promise<void> {
  const cfg = getEmailConfig();
  await getGraphClient().api(`/users/${encodeURIComponent(cfg.senderMailbox)}/sendMail`)
    .middlewareOptions([new RetryHandlerOptions(0, 0)])
    .post({ message: { subject: renderSubject(input.subject, input.data) || 'Notification', importance: 'normal', body: { contentType: 'HTML', content: renderEmailHtml(input.blocks, input.data) }, toRecipients: [{ emailAddress: { address: input.recipient } }], from: { emailAddress: { address: cfg.senderMailbox } }, replyTo: [{ emailAddress: { address: cfg.senderMailbox } }] }, saveToSentItems: true });
}

/** Uses existing admin templates and renderer; only transport retry ownership changes. */
export async function sendLifecycleNotification(notice: SlaNotification, contact: SlaContactSnapshot, document: SlaTrackingDocument, spaBaseUrl: string, dependencies: LifecycleEmailDependencies = {}): Promise<void> {
  if (notice.kind !== 'lifecycle' || !eventFor(document, notice)) throw new SlaNotificationSendError('event_not_committed', { certainty: 'rejected' });
  const keys = actionKeys(notice);
  if (keys.length > 1) {
    const targets: { instanceId: string; deadlineRevision: number }[] = JSON.parse(notice.payload?.lifecycleTargets ?? '[]');
    const parts = keys.flatMap(key => {
      const issued = targets.flatMap(target => document.steps.filter(step => step.instanceId === target.instanceId && step.stepKey === key && step.deadlineRevision === target.deadlineRevision));
      const active = issued.find(step => step.status === 'active');
      // A disabled SLA still permits the real signing action; an issued closed action does not.
      if (!active && targets.some(target => document.steps.some(step => step.instanceId === target.instanceId && step.stepKey === key))) return [];
      return [instruction(key, active?.dueAt)];
    });
    if (!parts.length) throw new SlaNotificationSendError('action_unavailable', { certainty: 'rejected' });
    notice = { ...notice, payload: { ...notice.payload, ...parts[0], slaInstruction: parts.map(part => part.slaInstruction).join(' ') } };
  }
  return sendSlaTemplateNotification(notice, contact, document, spaBaseUrl, dependencies);
}

export async function sendSlaTemplateNotification(notice: SlaNotification, contact: SlaContactSnapshot, document: SlaTrackingDocument, spaBaseUrl: string, dependencies: LifecycleEmailDependencies = {}): Promise<void> {
  if (!contact.email?.trim()) throw new SlaNotificationSendError('recipient_email_missing', { certainty: 'rejected' });
  let template: Pick<EmailTemplateRow, 'subject' | 'blocks'>;
  let data: Record<string, string>;
  try {
    const matches = (await (dependencies.templates ?? getActiveTemplatesForEvent)(notice.eventKey!)).filter(item => item.recipientRole === notice.audience);
    if (matches.length > 1) throw new Error('Ambiguous active templates');
    const selected = matches[0] ?? getDefaultTemplatesForEvent(notice.eventKey!).find(item => item.recipientRole === notice.audience);
    if (!selected) throw new Error('No lifecycle template');
    template = selected;
    const request = await (dependencies.requestData ?? getRequestForNotification)(document.requestId, spaBaseUrl, { document, notification: notice });
    data = { ...request.data, ...notice.payload };
  } catch {
    throw new SlaNotificationSendError('template_data_unavailable', { certainty: 'rejected', statusCode: 503 });
  }
  try { await (dependencies.send ?? sendOnce)({ ...template, data, recipient: contact.email.trim() }); }
  catch (error) {
    const status = (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status;
    const retryHeader = (error as { headers?: { get?: (name: string) => string | null; 'retry-after'?: string } })?.headers;
    const retry = Number(retryHeader?.get?.('Retry-After') ?? retryHeader?.['retry-after']);
    throw new SlaNotificationSendError('graph_send_failed', { certainty: status && status >= 400 && status < 500 ? 'rejected' : 'unknown', statusCode: status, retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : undefined });
  }
}

/** Caller must enter its explicit portal environment context before constructing this IO. */
export function createLifecycleNotificationIo(spaBaseUrl: string, resolveContacts: (key: SlaStepKey, requestId: string) => Promise<SlaContactSnapshot[]>): SlaLifecycleNotificationIo {
  assertSlaEnabledForPortal(spaBaseUrl);
  const siteId = currentPowerPageSiteId();
  if (!siteId) throw new Error('sla_lifecycle_site_required');
  return {
    expectedSiteId: siteId,
    now: () => new Date().toISOString(),
    read: async requestId => {
      assertGuid(requestId, 'request ID');
      const row = await dvGet<Record<string, unknown>>(`gcp_requests(${requestId})?$select=gcp_requestid,gcp_requeststatus,gcp_decisioncode,gcp_lastupdateddate,_gcp_requestorname_value,gcp_slatrackingjson`);
      if (!row.gcp_slatrackingjson) return null;
      if (typeof row.gcp_slatrackingjson !== 'string') throw new Error('sla_lifecycle_document_invalid');
      const document = JSON.parse(row.gcp_slatrackingjson) as SlaTrackingDocument;
      if (document.schemaVersion !== 1 || document.siteId !== siteId || document.requestId !== requestId || !Array.isArray(document.notifications) || !Array.isArray(document.events) || !Array.isArray(document.steps)) throw new Error('sla_lifecycle_scope_mismatch');
      const etag = row['@odata.etag'];
      if (typeof etag !== 'string' || !/^W\/"[^"\r\n]+"$/.test(etag)) throw new Error('sla_lifecycle_etag_required');
      return { etag, document, row };
    },
    write: async (requestId, expectedEtag, document) => {
      assertGuid(requestId, 'request ID');
      if (!/^W\/"[^"\r\n]+"$/.test(expectedEtag) || document.siteId !== siteId || document.requestId !== requestId) throw new Error('sla_lifecycle_write_scope_mismatch');
      await executeChangeSet([{ method: 'PATCH', path: `gcp_requests(${requestId})`, headers: { 'If-Match': expectedEtag }, body: { gcp_slatrackingjson: JSON.stringify(document) } }]);
    },
    resolveContacts: (step, requestId) => resolveContacts(step.stepKey, requestId),
    send: async () => { throw new Error('sla_lifecycle_wrong_sender'); },
    resolveLifecycleContacts: (notice, document, row) => resolveLifecycleNotificationContacts(notice, document, row, key => resolveContacts(key, document.requestId)),
    sendLifecycle: (notice, contact, document) => sendLifecycleNotification(notice, contact, document, spaBaseUrl),
  };
}
