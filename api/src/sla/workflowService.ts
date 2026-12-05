import { createHash } from 'node:crypto';
import { bookingChoices } from '../../generated/bookingChoices.js';
import { parseUtcInstant } from './businessCalendar.js';
import { applySlaEvent, createSlaTracking } from './stepEngine.js';
import { validatePolicy } from './policy.js';
import type { SlaCalendars, SlaContactSnapshot, SlaEvent, SlaPolicy, SlaStepKey, SlaStepStart, SlaTrackingDocument } from './types.js';

export const WORKFLOW_ACTIONS = ['finalize_submission', 'verify', 'resubmit', 'review', 'save_review_comments', 'complete_review', 'acceptance', 'acknowledgement', 'endorsement', 'signature', 'booking_created', 'booking_rescheduled', 'booking_cancelled'] as const;
export type WorkflowAction = typeof WORKFLOW_ACTIONS[number];
export interface WorkflowIdentity { contactId: string; siteId: string }
export interface WorkflowRequest { id: string; etag: string; row: Record<string, unknown> }
export interface WorkflowInput {
  operationId: string;
  ifMatch?: string;
  status?: number;
  comment?: string;
  decisionCode?: number;
  infoAndCriteria?: string | null;
  text?: string;
  code?: '1a' | '2' | '3';
  section?: 'prepare' | 'confirm' | 'hoc';
  signUrl?: string;
  existingSignatureId?: string;
  reviewerComments?: string;
}
/** Validated by the production IO against current person, section, roster and saved image. */
export interface WorkflowSignatureMutation {
  id: string;
  contactId: string;
  section: 'prepare' | 'confirm' | 'hoc';
  usable: boolean;
  body?: Record<string, unknown>;
}
export interface WorkflowEvidence {
  thresholdsMet?: boolean;
  hocSigned?: boolean;
  signature?: WorkflowSignatureMutation;
}
export interface WorkflowIo {
  readonly ticketStatusEnabled: boolean;
  now(): string;
  readRequest(id: string): Promise<WorkflowRequest>;
  /** Must verify exact site, current roles, owner/company and action-specific eligibility. */
  authorize(action: WorkflowAction, request: WorkflowRequest, identity: WorkflowIdentity, input: WorkflowInput): Promise<void>;
  loadConfiguration(request: WorkflowRequest, siteId: string): Promise<SlaPolicy | null>;
  loadCalendars(versions: string[], siteId: string): Promise<SlaCalendars>;
  resolveContacts(stepKey: SlaStepKey, request: WorkflowRequest, input: WorkflowInput): Promise<SlaContactSnapshot[]>;
  validateAssociatedData(request: WorkflowRequest): Promise<void>;
  getSignatureEvidence(action: WorkflowAction, request: WorkflowRequest, input: WorkflowInput, identity: WorkflowIdentity): Promise<WorkflowEvidence>;
  /** Atomic changeset: guarded parent update and optional signature create share one transaction. */
  commit(requestId: string, etag: string, parentBody: Record<string, unknown>, signature?: WorkflowSignatureMutation): Promise<void>;
}

const [openTicketStatus, closedTicketStatus] = bookingChoices.requestTicketStatusChoices;
export interface PreparedWorkflowChange {
  parentBody: Record<string, unknown>;
  document: SlaTrackingDocument | null;
  signature?: WorkflowSignatureMutation;
  duplicate: boolean;
}

const INPUT_FIELDS: Record<WorkflowAction, readonly string[]> = {
  finalize_submission: [], verify: ['status', 'comment'], resubmit: [],
  review: ['decisionCode', 'infoAndCriteria'], save_review_comments: ['reviewerComments'], complete_review: [], acceptance: ['code'],
  acknowledgement: ['text'], endorsement: ['text'],
  signature: ['section', 'signUrl', 'existingSignatureId'],
  booking_created: [], booking_rescheduled: [], booking_cancelled: [],
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).filter(key => object[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(action: WorkflowAction, input: WorkflowInput, identity: WorkflowIdentity): string {
  const { ifMatch: _etag, ...payload } = input;
  return createHash('sha256').update(canonical({ action, payload, identity })).digest('hex');
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

function validateInput(action: WorkflowAction, input: WorkflowInput): void {
  if (!WORKFLOW_ACTIONS.includes(action)) throw new Error('Unsupported workflow action.');
  requireText(input?.operationId, 'Operation ID');
  if (input.operationId.length > 200) throw new Error('Operation ID is too long.');
  const allowed = new Set(['operationId', 'ifMatch', ...INPUT_FIELDS[action]]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new Error(`Unsupported workflow field: ${key}.`);
  if (input.ifMatch !== undefined && (typeof input.ifMatch !== 'string' || !input.ifMatch.trim() || input.ifMatch === '*')) throw new Error('A concrete request version is required.');
}

function tracking(request: WorkflowRequest, siteId: string): SlaTrackingDocument | null {
  const raw = request.row.gcp_slatrackingjson;
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('Invalid SLA tracking document.');
  const document = JSON.parse(raw) as SlaTrackingDocument;
  if (document.schemaVersion !== 1 || document.siteId !== siteId || document.requestId !== request.id || !Array.isArray(document.events) || !Array.isArray(document.steps) || !Array.isArray(document.notifications)) throw new Error('SLA tracking document identity or schema mismatch.');
  return document;
}

function meaningfulComments(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const value = raw.trim();
  try {
    const parsed = JSON.parse(value) as unknown;
    const blocks = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).blocks : undefined;
    return Array.isArray(blocks) && blocks.some(block => {
      if (!block || typeof block !== 'object') return false;
      const entry = block as Record<string, unknown>;
      if (entry.type === 'text') return typeof entry.text === 'string' && Boolean(entry.text.trim());
      return ['bulleted-list', 'numbered-list'].includes(String(entry.type)) && Array.isArray(entry.items) && entry.items.every(item => typeof item === 'string') && entry.items.some(item => item.trim());
    });
  } catch {
    return !value.startsWith('{') && !value.startsWith('[');
  }
}

function stateAllowed(status: number, allowed: readonly number[]): void {
  if (!allowed.includes(status)) throw new Error('This workflow action is not available in the current request state.');
}

function reviewTargets(code: number, category: number, matter: number): { status: number; outcome: number } {
  switch (code) {
    case 1: return { status: 5, outcome: [9, 13].includes(matter) ? 1 : category === 2 ? 3 : 2 };
    case 2: return { status: 16, outcome: 4 };
    case 3: return { status: 17, outcome: category === 2 ? 6 : 5 };
    case 4: return { status: 18, outcome: 7 };
    case 5: return { status: 19, outcome: 8 };
    default: throw new Error('Unsupported review decision code.');
  }
}

/** Prepares a guarded parent change for standalone workflow or the existing atomic booking batch. */
export async function prepareWorkflowChange(request: WorkflowRequest, action: WorkflowAction, input: WorkflowInput, identity: WorkflowIdentity, io: WorkflowIo): Promise<PreparedWorkflowChange> {
  validateInput(action, input);
  requireText(request.id, 'Request ID');
  requireText(request.etag, 'Current request version');
  if (request.etag === '*') throw new Error('A concrete current request version is required.');
  requireText(identity.contactId, 'Authenticated contact');
  requireText(identity.siteId, 'Authenticated site');
  await io.authorize(action, request, identity, input);
  let document = tracking(request, identity.siteId);
  const hash = fingerprint(action, input, identity);
  const previous = document?.events.find(event => event.operationId === input.operationId);
  if (previous) {
    if (previous.evidence?.workflowFingerprint !== hash) throw new Error('Operation idempotency key was reused with a different payload.');
    let signature: WorkflowSignatureMutation | undefined;
    if (action === 'signature') {
      const evidence = previous.evidence;
      if (typeof evidence.signatureId !== 'string' || !evidence.signatureId || evidence.signatoryContactId !== identity.contactId || evidence.signatureSection !== input.section) throw new Error('Committed signature evidence requires reconciliation.');
      signature = { id: evidence.signatureId, contactId: identity.contactId, section: input.section!, usable: true };
    }
    return { parentBody: {}, document, signature, duplicate: true };
  }
  // Finalization retries from other tabs may arrive after business progress. Never reenroll.
  if (action === 'finalize_submission' && document?.events.some(event => event.type === 'finalize_submission') && Number(request.row.gcp_requeststatus) !== 16) return { parentBody: {}, document, duplicate: true };
  if (input.ifMatch !== undefined && input.ifMatch !== request.etag) throw new Error('Request version conflict; reload before submitting.');

  const status = Number(request.row.gcp_requeststatus);
  const category = Number(request.row.gcp_category);
  const matter = Number(request.row.gcp_mattertype);
  const at = new Date(parseUtcInstant(io.now())).toISOString();
  const parentBody: Record<string, unknown> = {};
  const available = new Set<SlaStepKey>();
  const complete = new Set<SlaStepKey>();
  const cancel = new Set<SlaStepKey>();
  let signature: WorkflowSignatureMutation | undefined;
  let signedSection: SlaStepKey | undefined;
  const active = (key: SlaStepKey) => document?.steps.filter(step => step.stepKey === key && step.status === 'active') ?? [];

  switch (action) {
    case 'finalize_submission':
    case 'resubmit': {
      stateAllowed(status, action === 'resubmit' ? [16] : [1, 16]);
      await io.validateAssociatedData(request);
      if (status === 16) {
        // Additional edits during an already finalized correction do not restart re-review.
        if (typeof request.row.gcp_lastupdateddate === 'string' && request.row.gcp_lastupdateddate.trim()) return { parentBody: {}, document, duplicate: true };
        parentBody.gcp_outcome = 4;
        parentBody.gcp_lastupdateddate = at;
        complete.add('requester_resubmission');
        available.add('reviewer_rereview');
      } else {
        if (!document) document = createSlaTracking(request.id, identity.siteId, at);
        parentBody.gcp_submittedon = at;
        if (io.ticketStatusEnabled) parentBody.gcp_ticketstatus = openTicketStatus.value;
        available.add('verifier_approval');
      }
      break;
    }
    case 'verify': {
      stateAllowed(status, [1]);
      const target = input.status;
      let allowed = [0, 16, 2, 19, 1];
      if ([1, 5, 10, 11, 13, 14].includes(matter)) allowed = allowed.filter(value => value !== 2);
      if ([10, 11, 13, 14].includes(matter)) allowed.push(9);
      if (matter === 12) allowed = [0, 1];
      if (typeof target !== 'number' || !allowed.includes(target)) throw new Error('Verification status is not supported for this matter.');
      // authorize must additionally validate W against the current RTP special-project child.
      parentBody.gcp_requeststatus = target;
      parentBody.gcp_verifier_comment = requireText(input.comment, 'Verifier comment');
      parentBody.gcp_verifydate = at;
      parentBody['gcp_Verified_by@odata.bind'] = `/contacts(${identity.contactId})`;
      if (target === 16) { parentBody.gcp_outcome = 4; parentBody.gcp_lastupdateddate = null; available.add('requester_resubmission'); }
      if (target !== 1) complete.add('verifier_approval');
      if (target === 2) available.add('engagement_booking');
      if (target === 9) available.add('acknowledgement');
      break;
    }
    case 'save_review_comments': {
      stateAllowed(status, [3, 16]);
      if (status === 16 && (request.row.gcp_outcome !== 4 || !request.row.gcp_lastupdateddate)) throw new Error('Resubmission is not yet finalized for comments.');
      if (!meaningfulComments(input.reviewerComments)) throw new Error('A meaningful reviewer comment is required.');
      parentBody.gcp_reviewercomments = input.reviewerComments;
      parentBody['gcp_Reviewedby@odata.bind'] = `/contacts(${identity.contactId})`;
      break;
    }
    case 'review': {
      stateAllowed(status, [3, 4, 16]);
      if (status === 16 && (request.row.gcp_outcome !== 4 || !request.row.gcp_lastupdateddate)) throw new Error('Resubmission is not yet finalized for re-review.');
      if (!meaningfulComments(request.row.gcp_reviewercomments)) throw new Error('A meaningful saved reviewer comment is required.');
      const targets = reviewTargets(Number(input.decisionCode), category, matter);
      parentBody.gcp_decisioncode = input.decisionCode;
      parentBody.gcp_requeststatus = targets.status;
      parentBody.gcp_outcome = targets.outcome;
      parentBody.gcp_reviewdate = at;
      parentBody.gcp_lastupdateddate = null;
      parentBody['gcp_Reviewedby@odata.bind'] = `/contacts(${identity.contactId})`;
      if (input.infoAndCriteria !== undefined) {
        if (input.infoAndCriteria !== null && typeof input.infoAndCriteria !== 'string') throw new Error('Info and criteria must be text.');
        parentBody.gcp_infoandcriteriaforreview = input.infoAndCriteria;
      }
      complete.add('reviewer_approval');
      complete.add('reviewer_rereview');
      if (targets.status === 16) available.add('requester_resubmission');
      if (targets.status === 5) { available.add('prepare_signature'); available.add('confirm_signature'); }
      break;
    }
    case 'complete_review': {
      stateAllowed(status, [5]);
      if (!(await io.getSignatureEvidence(action, request, input, identity)).thresholdsMet) throw new Error('Saved signature minimum thresholds have not been met.');
      parentBody.gcp_requeststatus = 6;
      cancel.add('prepare_signature');
      cancel.add('confirm_signature');
      available.add('hoc_acceptance');
      break;
    }
    case 'signature': {
      if (!['prepare', 'confirm', 'hoc'].includes(String(input.section))) throw new Error('Signature section is required.');
      stateAllowed(status, input.section === 'hoc' ? [6] : [5]);
      const evidence = await io.getSignatureEvidence(action, request, input, identity);
      signature = evidence.signature;
      if (!signature?.usable || !signature.id?.trim() || signature.contactId !== identity.contactId || signature.section !== input.section) throw new Error('Verified usable signature evidence for the current person and section is required.');
      if (input.section !== 'hoc') signedSection = input.section === 'prepare' ? 'prepare_signature' : 'confirm_signature';
      // HOC saving its image does not complete final acceptance.
      break;
    }
    case 'acceptance': {
      stateAllowed(status, [6]);
      if (![1, 2].includes(category)) throw new Error('Unsupported request category.');
      if (!['1a', '2', '3'].includes(String(input.code))) throw new Error('Acceptance conclusion is required.');
      if (!(await io.getSignatureEvidence(action, request, input, identity)).hocSigned) throw new Error('A saved HOC signature is required for acceptance.');
      parentBody.gcp_reviewconclusioncode1a = input.code === '1a';
      parentBody.gcp_reviewconclusioncode1b = false;
      parentBody.gcp_reviewconclusioncode2 = input.code === '2';
      parentBody.gcp_reviewconclusioncode3 = input.code === '3';
      parentBody.gcp_reviewconclusioncode1bcomment = '';
      parentBody.gcp_acceptancedate = new Date(Date.parse(at) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
      parentBody.gcp_requeststatus = category === 2 ? 11 : 9;
      complete.add('hoc_acceptance');
      available.add(category === 2 ? 'endorsement' : 'acknowledgement');
      break;
    }
    case 'acknowledgement':
    case 'endorsement': {
      const acknowledgement = action === 'acknowledgement';
      stateAllowed(status, acknowledgement ? [9, 8] : [11, 8]);
      if (category !== (acknowledgement ? 1 : 2)) throw new Error('Letter action does not match the request category.');
      parentBody[acknowledgement ? 'gcp_acklettertextcontent' : 'gcp_endorselettertextcontent'] = requireText(input.text, 'Letter text');
      parentBody[acknowledgement ? 'gcp_acknowledgementdate' : 'gcp_endorsementdate'] = at.slice(0, 10);
      parentBody.gcp_requeststatus = acknowledgement ? 10 : 12;
      if (io.ticketStatusEnabled) parentBody.gcp_ticketstatus = closedTicketStatus.value;
      complete.add(action);
      break;
    }
    case 'booking_created':
      stateAllowed(status, [2, 3]);
      complete.add('engagement_booking');
      available.add('reviewer_approval');
      break;
    case 'booking_rescheduled':
      stateAllowed(status, [2, 3]);
      break;
    case 'booking_cancelled':
      stateAllowed(status, [2, 3]);
      // Reservation changes retain the original issued review deadline.
      break;
  }

  if (!document) return { parentBody, document: null, signature, duplicate: false };
  const event: SlaEvent = { operationId: input.operationId, type: action, at, actorContactId: identity.contactId, evidence: { workflowFingerprint: hash }, completeInstanceIds: [...complete].flatMap(key => active(key).map(step => step.instanceId)), cancelInstanceIds: [...cancel].flatMap(key => active(key).map(step => step.instanceId)) };
  // A real transition also closes unavailable stages that had no instance to
  // complete/cancel. Ordinary saves carry no such evidence.
  for (const key of [...complete, ...cancel]) event.evidence![`workflowClosed:${key}`] = true;
  if (signature) Object.assign(event.evidence!, {
    signatureId: signature.id, signatureSection: signature.section, signatoryContactId: signature.contactId,
  });
  if (event.cancelInstanceIds?.length) event.reason = action === 'complete_review' ? 'noLongerAvailable' : 'Booking cancelled';
  if (signedSection && signature) {
    const personSteps = active(signedSection).filter(step => step.responsibleContacts.some(contact => contact.contactId === identity.contactId));
    event.completeInstanceIds!.push(...personSteps.map(step => step.instanceId));
    event.signatureReferences = Object.fromEntries(personSteps.map(step => [step.instanceId, signature!.id]));
  }

  const starts: SlaStepStart[] = [];
  if (available.size) {
    const loaded = await io.loadConfiguration(request, identity.siteId);
    const policy = loaded ? validatePolicy(loaded) : null;
    if (policy && (policy.siteId !== identity.siteId || (policy.category !== null && policy.category !== category) || (policy.matter !== null && policy.matter !== matter))) throw new Error('SLA policy does not match this request scope.');
    for (const key of available) {
      const rule = policy?.rules.find(item => item.stepKey === key && item.enabled);
      if (!rule || !policy) continue;
      // Availability refreshes retain the existing independent clock/cycle.
      if (active(key).length) continue;
      const resolved = await io.resolveContacts(key, request, input);
      const contacts = [...new Map(resolved.map(contact => [contact.contactId, contact])).values()];
      if (!contacts.length) { event.evidence![`assignmentUnavailable:${key}`] = true; continue; }
      const cycle = Math.max(0, ...document.steps.filter(step => step.stepKey === key).map(step => step.cycle)) + 1;
      const groups = key === 'prepare_signature' || key === 'confirm_signature' ? contacts.map(contact => [contact]) : [contacts];
      for (const responsibleContacts of groups) {
        const suffix = createHash('sha256').update(canonical([request.id, key, cycle, responsibleContacts.map(contact => contact.contactId).sort()])).digest('hex').slice(0, 24);
        starts.push({ instanceId: `${key}:${suffix}`, stepKey: key, cycle, assignmentGeneration: createHash('sha256').update(canonical(responsibleContacts.map(contact => contact.contactId).sort())).digest('hex').slice(0, 24), responsibleContacts, policyVersion: policy.version, calendarVersion: policy.calendarVersion, rule });
      }
    }
  }
  const versions = [...new Set([...document.steps.filter(step => step.status === 'active').map(step => step.calendarVersion), ...starts.map(step => step.calendarVersion)])];
  let calendars: SlaCalendars;
  try { calendars = await io.loadCalendars(versions, identity.siteId); }
  catch (error) { if (starts.length) throw error; calendars = {}; }
  document = applySlaEvent(document, event, starts, { now: at, calendars });
  parentBody.gcp_slatrackingjson = JSON.stringify(document);
  return { parentBody, document, signature, duplicate: false };
}

export async function executeWorkflowAction(requestId: string, action: WorkflowAction, input: WorkflowInput, identity: WorkflowIdentity, io: WorkflowIo): Promise<PreparedWorkflowChange> {
  const request = await io.readRequest(requestId);
  if (request.id !== requestId) throw new Error('Request identity mismatch.');
  const prepared = await prepareWorkflowChange(request, action, input, identity, io);
  if (!prepared.duplicate && (Object.keys(prepared.parentBody).length || prepared.signature?.body)) await io.commit(request.id, request.etag, prepared.parentBody, prepared.signature);
  return prepared;
}
