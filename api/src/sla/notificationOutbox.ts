import { createHash, randomUUID } from 'node:crypto';
import type { SlaContactSnapshot, SlaNotification, SlaStepInstance, SlaTrackingDocument } from './types';

export interface SlaNotificationRead {
  etag: string;
  document: SlaTrackingDocument;
  row?: Record<string, unknown>;
}

export interface SlaNotificationIo {
  expectedSiteId?: string;
  read(requestId: string): Promise<SlaNotificationRead | null>;
  /** Must use the actual request-row ETag as If-Match, never '*'. */
  write(requestId: string, expectedEtag: string, document: SlaTrackingDocument): Promise<void>;
  now(): string;
  /** Resolve only current, eligible contacts from the exact request/site. Failure must throw. */
  resolveContacts(step: SlaStepInstance, requestId: string): Promise<SlaContactSnapshot[]>;
  /** Resolves when transport accepts the message, not when a mailbox delivers it. */
  send(notification: SlaNotification, step: SlaStepInstance, contact: SlaContactSnapshot, document: SlaTrackingDocument): Promise<void>;
}

export interface SlaNotificationResult {
  created: number;
  accepted: number;
  suppressed: number;
  unknown: number;
  failed: number;
  conflicts: number;
}

export interface SlaNotificationQueuePolicy {
  includes(notification: SlaNotification): boolean;
  evaluate(notification: SlaNotification, current: SlaNotificationRead, now: number): { reason: string | null; eligible: boolean; step?: SlaStepInstance };
  resolveContacts(notification: SlaNotification, current: SlaNotificationRead, step?: SlaStepInstance): Promise<SlaContactSnapshot[]>;
  send(notification: SlaNotification, contact: SlaContactSnapshot, current: SlaNotificationRead, step?: SlaStepInstance): Promise<void>;
}

export class SlaNotificationSendError extends Error {
  readonly certainty: 'rejected' | 'unknown';
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number;

  constructor(code: string, options: { certainty: 'rejected' | 'unknown'; statusCode?: number; retryAfterSeconds?: number }) {
    // Never retain transport messages, addresses, payloads, or arbitrary error details.
    super(/^[a-z_]{1,64}$/.test(code) ? code : 'transport_error');
    this.name = 'SlaNotificationSendError';
    this.certainty = options.certainty;
    this.statusCode = options.statusCode;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

const MAX_ATTEMPTS = 5;
const CAS_ATTEMPTS = 8;
const LEASE_MS = 5 * 60_000;

function instant(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error('sla_notification_invalid_instant');
  return parsed;
}

function contactKey(value: string): string {
  return value.trim().replace(/[{}]/g, '').toLowerCase();
}

function contactsById(contacts: SlaContactSnapshot[]): Map<string, SlaContactSnapshot> {
  return new Map(contacts.filter(contact => typeof contact.contactId === 'string' && contactKey(contact.contactId)).map(contact => [contactKey(contact.contactId), contact]));
}

function conflict(error: unknown): boolean {
  const candidate = error as { statusCode?: number; status?: number; code?: string } | null;
  return candidate?.statusCode === 412 || candidate?.statusCode === 409 || candidate?.status === 412 || candidate?.status === 409 || candidate?.code === 'etag_conflict' || candidate?.code === 'precondition_failed';
}

async function read(requestId: string, io: SlaNotificationIo): Promise<SlaNotificationRead | null> {
  const current = await io.read(requestId);
  if (!current) return null;
  if (!current.etag || current.etag === '*') throw new Error('sla_notification_etag_required');
  if (current.document.requestId !== requestId || (io.expectedSiteId && current.document.siteId !== io.expectedSiteId)) throw new Error('sla_notification_scope_mismatch');
  return current;
}

async function save(requestId: string, current: SlaNotificationRead, document: SlaTrackingDocument, io: SlaNotificationIo, result: SlaNotificationResult): Promise<boolean> {
  document.revision = current.document.revision + 1;
  document.updatedAt = io.now();
  try {
    await io.write(requestId, current.etag, document);
    return true;
  } catch (error) {
    if (!conflict(error)) throw error;
    result.conflicts++;
    return false;
  }
}

function obsolete(notification: SlaNotification, step: SlaStepInstance | undefined, now: number): string | null {
  if (!step || step.status !== 'active') return 'action_unavailable';
  if (!step.rule.enabled) return 'rule_disabled';
  if (notification.deadlineRevision !== step.deadlineRevision || notification.dueAt !== step.dueAt) return 'deadline_revised';
  if (notification.kind === 'reminder') {
    if (!step.rule.reminder.enabled || !step.reminderAt) return 'reminder_disabled';
    if (now > instant(step.dueAt)) return 'reminder_window_missed';
  } else if (!step.rule.breachEmail) return 'breach_email_disabled';
  return null;
}

function dueKind(step: SlaStepInstance, now: number): 'reminder' | 'breach' | null {
  if (step.status !== 'active' || !step.rule.enabled) return null;
  if (now > instant(step.dueAt)) return step.rule.breachEmail ? 'breach' : null;
  if (step.rule.reminder.enabled && step.reminderAt && now >= instant(step.reminderAt)) return 'reminder';
  return null;
}

function isDue(notification: SlaNotification, step: SlaStepInstance, now: number): boolean {
  return notification.kind === 'breach' ? now > instant(step.dueAt) : Boolean(step.reminderAt && now >= instant(step.reminderAt) && now <= instant(step.dueAt));
}

function releaseLease(notification: SlaNotification): void {
  delete notification.leaseId;
  delete notification.leaseExpiresAt;
  delete notification.leaseUntil;
}

function suppress(notification: SlaNotification, reason: string): void {
  notification.status = 'suppressed';
  notification.suppressionReason = reason;
  releaseLease(notification);
}

async function reconcile(requestId: string, io: SlaNotificationIo, result: SlaNotificationResult): Promise<void> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await read(requestId, io);
    if (!current) return;
    const document = structuredClone(current.document);
    const now = instant(io.now());
    let changed = false;
    let created = 0;
    let suppressed = 0;
    let unknown = 0;
    const contacts = new Map<string, Map<string, SlaContactSnapshot>>();
    for (const step of document.steps) {
      if (step.status !== 'active' || !step.rule.enabled) continue;
      if (now > instant(step.dueAt)) {
        if (!step.everBreached || !step.breachedAt) {
          step.everBreached = true;
          step.breachedAt ??= io.now();
          changed = true;
        }
        const revision = step.deadlineRevisions.find(item => item.revision === step.deadlineRevision);
        if (revision && !revision.wasBreached) {
          revision.wasBreached = true;
          revision.breachedAt ??= step.breachedAt;
          changed = true;
        }
      }
      try {
        contacts.set(step.instanceId, contactsById(await io.resolveContacts(step, requestId)));
      } catch {
        // Unavailable assignments are never interpreted as a site-wide fallback or an empty pool.
      }
    }
    for (const notification of document.notifications) {
      if (notification.kind === 'lifecycle') continue;
      if (notification.status === 'leased') {
        const expiry = notification.leaseExpiresAt ?? notification.leaseUntil;
        if (!expiry || instant(expiry) <= now) {
          notification.status = 'unknown';
          notification.errorCode = 'expired_lease_unknown';
          releaseLease(notification);
          changed = true;
          unknown++;
        }
        continue;
      }
      if (notification.status !== 'pending') continue;
      const step = document.steps.find(item => item.instanceId === notification.instanceId);
      const reason = obsolete(notification, step, now);
      const currentContacts = contacts.get(notification.instanceId);
      if (reason || (currentContacts && !currentContacts.has(contactKey(notification.contactId)))) {
        suppress(notification, reason ?? 'contact_removed');
        changed = true;
        suppressed++;
      }
    }
    for (const step of document.steps) {
      const kind = dueKind(step, now);
      const currentContacts = contacts.get(step.instanceId);
      if (!kind || !currentContacts) continue;
      for (const contactId of currentContacts.keys()) {
        const exists = document.notifications.some(item => item.instanceId === step.instanceId && item.deadlineRevision === step.deadlineRevision && item.kind === kind && contactKey(item.contactId) === contactId);
        if (exists) continue;
        const id = createHash('sha256').update(JSON.stringify([document.requestId, step.instanceId, step.deadlineRevision, kind, contactId])).digest('hex');
        document.notifications.push({ id, instanceId: step.instanceId, deadlineRevision: step.deadlineRevision, kind, contactId, dueAt: step.dueAt, status: 'pending', attempts: 0, createdAt: io.now() });
        created++;
        changed = true;
      }
    }
    if (!changed) return;
    if (await save(requestId, current, document, io, result)) {
      result.created += created;
      result.suppressed += suppressed;
      result.unknown += unknown;
      return;
    }
  }
  throw new Error('sla_notification_contention');
}

async function updateOwned(requestId: string, id: string, leaseId: string, update: (notification: SlaNotification) => void, io: SlaNotificationIo, result: SlaNotificationResult): Promise<boolean> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await read(requestId, io);
    if (!current) return false;
    const document = structuredClone(current.document);
    const notification = document.notifications.find(item => item.id === id);
    if (!notification || notification.status !== 'leased' || notification.leaseId !== leaseId) return false;
    update(notification);
    if (await save(requestId, current, document, io, result)) return true;
  }
  throw new Error('sla_notification_contention');
}

async function dispatch(requestId: string, id: string, io: SlaNotificationIo, result: SlaNotificationResult, policy: SlaNotificationQueuePolicy): Promise<void> {
  const leaseId = randomUUID();
  let claimed = false;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await read(requestId, io);
    if (!current) return;
    const document = structuredClone(current.document);
    const notification = document.notifications.find(item => item.id === id);
    if (!notification || notification.status !== 'pending' || !policy.includes(notification)) return;
    const now = instant(io.now());
    const { reason, eligible } = policy.evaluate(notification, { ...current, document }, now);
    if (reason) {
      suppress(notification, reason);
      if (await save(requestId, current, document, io, result)) { result.suppressed++; return; }
      continue;
    }
    if (!eligible || (notification.nextAttemptAt && now < instant(notification.nextAttemptAt))) return;
    if (notification.attempts >= MAX_ATTEMPTS) {
      notification.status = 'failed';
      notification.errorCode = 'retry_limit';
      if (await save(requestId, current, document, io, result)) result.failed++;
      return;
    }
    notification.status = 'leased';
    notification.leaseId = leaseId;
    notification.leaseExpiresAt = new Date(now + LEASE_MS).toISOString();
    notification.attempts++;
    notification.lastAttemptAt = io.now();
    delete notification.nextAttemptAt;
    if (await save(requestId, current, document, io, result)) { claimed = true; break; }
  }
  if (!claimed) return;

  // Claim before any transport side effect, then revalidate current assignments and workflow.
  let current = await read(requestId, io);
  if (!current) return;
  let notification = current.document.notifications.find(item => item.id === id);
  if (!notification || notification.status !== 'leased' || notification.leaseId !== leaseId) return;
  let evaluation = policy.evaluate(notification, current, instant(io.now()));
  let reason = evaluation.reason;
  let contact: SlaContactSnapshot | undefined;
  if (!reason && evaluation.eligible) {
    try {
      contact = contactsById(await policy.resolveContacts(notification, current, evaluation.step)).get(contactKey(notification.contactId));
      if (!contact) reason = 'contact_removed';
    } catch {
      const failed = notification.attempts >= MAX_ATTEMPTS;
      const persisted = await updateOwned(requestId, id, leaseId, notice => {
        notice.status = notice.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
        notice.errorCode = 'assignment_unavailable';
        notice.nextAttemptAt = new Date(instant(io.now()) + LEASE_MS).toISOString();
        releaseLease(notice);
      }, io, result);
      if (persisted && failed) result.failed++;
      return;
    }
  }
  current = await read(requestId, io);
  if (!current) return;
  notification = current.document.notifications.find(item => item.id === id);
  if (!notification || notification.status !== 'leased' || notification.leaseId !== leaseId) return;
  evaluation = policy.evaluate(notification, current, instant(io.now()));
  reason = evaluation.reason ?? reason;
  if (reason || !evaluation.eligible || !contact) {
    if (await updateOwned(requestId, id, leaseId, notice => suppress(notice, reason ?? 'action_unavailable'), io, result)) result.suppressed++;
    return;
  }
  if (instant(notification.leaseExpiresAt ?? notification.leaseUntil ?? '') <= instant(io.now())) return;

  let sendError: unknown;
  let accepted = false;
  try {
    await policy.send(notification, contact, current, evaluation.step);
    accepted = true;
  } catch (error) {
    sendError = error;
  }
  const transport = sendError instanceof SlaNotificationSendError ? sendError : null;
  const status = (sendError as { statusCode?: number; status?: number } | null)?.statusCode ?? (sendError as { status?: number } | null)?.status;
  const rejected = transport ? transport.certainty === 'rejected' : status === 429;
  const retryable = rejected && (status === 429 || Boolean(status && status >= 500 && status < 600));
  const retryAfter = transport?.retryAfterSeconds;
  const delay = Number.isFinite(retryAfter) && retryAfter! > 0 ? Math.min(retryAfter!, 86_400) * 1000 : 60_000 * Math.min(2 ** (notification.attempts - 1), 16);
  const outcome = accepted ? 'accepted' : !rejected ? 'unknown' : retryable && notification.attempts < MAX_ATTEMPTS ? 'pending' : 'failed';
  try {
    const persisted = await updateOwned(requestId, id, leaseId, notice => {
      notice.status = outcome;
      releaseLease(notice);
      if (accepted) { notice.acceptedAt = io.now(); delete notice.errorCode; }
      else notice.errorCode = outcome === 'unknown' ? 'transport_outcome_unknown' : status === 429 ? 'rate_limited' : 'transport_rejected';
      if (outcome === 'pending') notice.nextAttemptAt = new Date(instant(io.now()) + delay).toISOString();
    }, io, result);
    if (persisted && outcome !== 'pending') result[outcome]++;
  } catch (error) {
    // A transport success followed by persistence failure cannot safely be retried.
    // Try to record uncertainty; if storage is still down the durable lease expires to unknown.
    if (accepted) {
      await updateOwned(requestId, id, leaseId, notice => {
        notice.status = 'unknown';
        notice.errorCode = 'acceptance_persistence_unknown';
        releaseLease(notice);
      }, io, result);
    }
    throw error;
  }
}

/** Shared lease, current-recipient recheck and durable transport outcome handling. */
export async function processDurableNotificationQueue(requestId: string, io: SlaNotificationIo, policy: SlaNotificationQueuePolicy, result: SlaNotificationResult = { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 }): Promise<SlaNotificationResult> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await read(requestId, io);
    if (!current) return result;
    const document = structuredClone(current.document);
    let unknown = 0;
    for (const notification of document.notifications) {
      if (!policy.includes(notification) || notification.status !== 'leased') continue;
      const expires = notification.leaseExpiresAt ?? notification.leaseUntil;
      if (!expires || instant(expires) <= instant(io.now())) {
        notification.status = 'unknown';
        notification.errorCode = 'expired_lease_unknown';
        releaseLease(notification);
        unknown++;
      }
    }
    if (!unknown) break;
    if (await save(requestId, current, document, io, result)) { result.unknown += unknown; break; }
    if (attempt === CAS_ATTEMPTS - 1) throw new Error('sla_notification_contention');
  }
  const current = await read(requestId, io);
  for (const notification of current?.document.notifications ?? []) {
    if (policy.includes(notification) && notification.status === 'pending') await dispatch(requestId, notification.id, io, result, policy);
  }
  return result;
}

export async function processRequestNotifications(requestId: string, io: SlaNotificationIo): Promise<SlaNotificationResult> {
  const result: SlaNotificationResult = { created: 0, accepted: 0, suppressed: 0, unknown: 0, failed: 0, conflicts: 0 };
  await reconcile(requestId, io, result);
  return processDurableNotificationQueue(requestId, io, {
    includes: notification => notification.kind !== 'lifecycle',
    evaluate: (notification, current, now) => {
      const step = current.document.steps.find(item => item.instanceId === notification.instanceId);
      return { reason: obsolete(notification, step, now), eligible: Boolean(step && isDue(notification, step, now)), step };
    },
    resolveContacts: (_notification, _current, step) => io.resolveContacts(step!, requestId),
    send: (notification, contact, current, step) => io.send(notification, step!, contact, current.document),
  }, result);
}
