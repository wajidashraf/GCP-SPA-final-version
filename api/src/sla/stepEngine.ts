import { createHash } from 'node:crypto';
import { addBusinessHours, calculateDueAt, calculateSlaMetrics, parseUtcInstant } from './businessCalendar.js';
import { validateRule } from './policy.js';
import type { BusinessCalendar, SlaCalendars, SlaEvent, SlaStepInstance, SlaStepStart, SlaSummary, SlaTrackingDocument } from './types.js';

function nonempty(value: string, label: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required.`);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).filter(key => object[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function calendarFor(version: string, siteId: string, calendars: SlaCalendars): BusinessCalendar {
  const calendar = calendars[version];
  if (!calendar || calendar.version !== version) throw new Error(`Frozen calendar version ${version} is unavailable.`);
  if (calendar.siteId !== siteId) throw new Error('Calendar belongs to a different site.');
  return calendar;
}

function identity(start: SlaStepStart): string {
  const individual = start.stepKey === 'prepare_signature' || start.stepKey === 'confirm_signature';
  return JSON.stringify([start.stepKey, start.cycle, individual ? start.responsibleContacts[0]?.contactId : null]);
}

function validateStart(start: SlaStepStart): void {
  nonempty(start.instanceId, 'Instance ID');
  nonempty(start.policyVersion, 'Policy version');
  nonempty(start.calendarVersion, 'Calendar version');
  nonempty(start.assignmentGeneration, 'Assignment generation');
  if (!Number.isSafeInteger(start.cycle) || start.cycle < 1) throw new Error('SLA cycle must be a positive whole number.');
  const rule = validateRule(start.rule);
  if (rule.stepKey !== start.stepKey) throw new Error('Rule and instance step must match.');
  if (!Array.isArray(start.responsibleContacts) || !start.responsibleContacts.length) throw new Error('Responsible contacts are unavailable.');
  const seen = new Set<string>();
  for (const contact of start.responsibleContacts) {
    nonempty(contact.contactId, 'Responsible contact ID');
    if (seen.has(contact.contactId)) throw new Error('Duplicate responsible contact.');
    seen.add(contact.contactId);
  }
  if ((start.stepKey === 'prepare_signature' || start.stepKey === 'confirm_signature') && start.responsibleContacts.length !== 1) throw new Error('Each signature SLA requires exactly one responsible contact.');
}

function deadline(startedAt: string, start: Pick<SlaStepStart, 'rule' | 'calendarVersion'>, siteId: string, calendars: SlaCalendars): { dueAt: string; reminderAt: string | null } {
  const calendar = calendarFor(start.calendarVersion, siteId, calendars);
  const dueAt = calculateDueAt(startedAt, start.rule.duration, calendar);
  let reminderAt: string | null = null;
  if (start.rule.reminder.enabled) {
    const available = calculateSlaMetrics(startedAt, dueAt, dueAt, calendar).actualBusinessMinutes;
    if (start.rule.reminder.hoursBeforeDue * 60 <= available) {
      const candidate = addBusinessHours(dueAt, -start.rule.reminder.hoursBeforeDue, calendar);
      if (parseUtcInstant(candidate) >= parseUtcInstant(startedAt)) reminderAt = candidate;
    }
  }
  return { dueAt, reminderAt };
}

function retainBreach(step: SlaStepInstance, at: string): void {
  if (parseUtcInstant(at) <= parseUtcInstant(step.dueAt)) return;
  step.everBreached = true;
  step.breachedAt ??= at;
  const revision = step.deadlineRevisions.find(item => item.revision === step.deadlineRevision);
  if (revision) {
    revision.wasBreached = true;
    revision.breachedAt ??= at;
  }
}

export function createSlaTracking(requestId: string, siteId: string, enrolledAt: string): SlaTrackingDocument {
  nonempty(requestId, 'Request ID');
  nonempty(siteId, 'Site ID');
  const at = new Date(parseUtcInstant(enrolledAt)).toISOString();
  return { schemaVersion: 1, revision: 0, requestId, siteId, enrolledAt: at, updatedAt: at, steps: [], events: [], notifications: [] };
}

export function applySlaEvent(document: SlaTrackingDocument, event: SlaEvent, starts: readonly SlaStepStart[], options: { now: string; calendars: SlaCalendars }): SlaTrackingDocument {
  if (document.schemaVersion !== 1 || !Array.isArray(document.steps) || !Array.isArray(document.events) || !Array.isArray(document.notifications)) throw new Error('Unsupported SLA tracking document.');
  nonempty(event.operationId, 'Operation ID');
  nonempty(event.type, 'Event type');
  const fingerprint = createHash('sha256').update(canonical({ event, starts })).digest('hex');
  const previous = document.events.find(item => item.operationId === event.operationId);
  if (previous) {
    if (previous.payloadFingerprint !== fingerprint) throw new Error('Operation idempotency key was reused with a different payload.');
    return structuredClone(document);
  }
  const at = parseUtcInstant(event.at);
  if (at > parseUtcInstant(options.now)) throw new Error('SLA event cannot be in the future.');
  if (at < parseUtcInstant(document.updatedAt) || at < parseUtcInstant(document.enrolledAt)) throw new Error('SLA event cannot precede tracking history; chronological reconciliation is required.');
  const result = structuredClone(document);
  const complete = new Set(event.completeInstanceIds ?? []);
  const cancel = new Set(event.cancelInstanceIds ?? []);
  if (complete.size !== (event.completeInstanceIds?.length ?? 0) || cancel.size !== (event.cancelInstanceIds?.length ?? 0)) throw new Error('Duplicate closing instance ID.');
  for (const id of complete) if (cancel.has(id)) throw new Error('Instance cannot be completed and cancelled together.');
  if (cancel.size && !event.reason?.trim()) throw new Error('Cancellation reason is required.');
  for (const id of Object.keys(event.signatureReferences ?? {})) {
    if (!complete.has(id)) throw new Error('Signature reference must identify a completing instance.');
    nonempty(event.signatureReferences![id], 'Signature reference');
  }
  for (const id of [...complete, ...cancel]) {
    const step = result.steps.find(item => item.instanceId === id);
    if (!step || step.status !== 'active') throw new Error(`Active SLA instance ${id} is unavailable.`);
    if (at < parseUtcInstant(step.startedAt)) throw new Error('Completion cannot precede instance start.');
    // Missing historical calendar metrics must never block a legitimate business action.
    try {
      step.metrics = calculateSlaMetrics(step.startedAt, step.dueAt, event.at, calendarFor(step.calendarVersion, result.siteId, options.calendars));
      delete step.metricsUnavailableReason;
    } catch (error) {
      delete step.metrics;
      step.metricsUnavailableReason = error instanceof Error ? error.message : 'SLA metrics unavailable.';
    }
    retainBreach(step, event.at);
    if (complete.has(id)) {
      step.status = 'completed';
      step.completedAt = new Date(at).toISOString();
      step.completedByContactId = event.actorContactId;
      step.outcome = at > parseUtcInstant(step.dueAt) ? 'completed_late' : 'completed_on_time';
      if (event.signatureReferences?.[id]) step.signatureId = event.signatureReferences[id];
    } else {
      step.status = 'cancelled';
      step.cancelledAt = new Date(at).toISOString();
      step.cancellationReason = event.reason;
      step.outcome = 'cancelled';
    }
    for (const notification of result.notifications) {
      // An in-flight send retains its lease: its eventual acceptance or unknown
      // outcome must survive a concurrent business action.
      if (notification.instanceId === id && ['pending', 'failed'].includes(notification.status)) {
        notification.status = 'suppressed';
        notification.suppressionReason = 'Action is no longer pending.';
      }
    }
  }
  const revised = new Set<string>();
  for (const change of event.deadlineChanges ?? []) {
    if (revised.has(change.instanceId) || complete.has(change.instanceId) || cancel.has(change.instanceId)) throw new Error('Duplicate or closing deadline revision instance.');
    revised.add(change.instanceId);
    const step = result.steps.find(item => item.instanceId === change.instanceId);
    if (!step || step.status !== 'active') throw new Error('Only an active instance may have a revised deadline.');
    nonempty(change.reason, 'Deadline revision reason');
    nonempty(change.policyVersion, 'Policy version');
    if (!validateRule(change.rule).enabled || change.rule.stepKey !== step.stepKey) throw new Error('Deadline revision must retain the enabled stage.');
    const next = deadline(step.startedAt, change, result.siteId, options.calendars);
    retainBreach(step, event.at);
    step.deadlineRevision++;
    step.policyVersion = change.policyVersion;
    step.calendarVersion = change.calendarVersion;
    step.rule = structuredClone(change.rule);
    step.dueAt = next.dueAt;
    step.reminderAt = next.reminderAt;
    step.deadlineRevisions.push({ revision: step.deadlineRevision, ...next, policyVersion: change.policyVersion, calendarVersion: change.calendarVersion, rule: structuredClone(change.rule), changedAt: new Date(at).toISOString(), operationId: event.operationId, reason: change.reason });
    retainBreach(step, event.at);
    for (const notification of result.notifications) {
      if (notification.instanceId === step.instanceId && ['pending', 'failed'].includes(notification.status)) {
        notification.status = 'suppressed';
        notification.suppressionReason = 'Deadline revision superseded.';
      }
    }
  }
  const startedInstanceIds: string[] = [];
  for (const start of starts) {
    validateStart(start);
    if (!start.rule.enabled) continue;
    const existingId = result.steps.find(step => step.instanceId === start.instanceId);
    if (existingId && identity(existingId) !== identity(start)) throw new Error('SLA instance ID collides with another action.');
    // Availability callbacks and assignment refreshes never silently restart a cycle.
    if (existingId || result.steps.some(step => identity(step) === identity(start))) continue;
    const { dueAt, reminderAt } = deadline(event.at, start, result.siteId, options.calendars);
    const step: SlaStepInstance = {
      ...structuredClone(start), status: 'active', startedAt: new Date(at).toISOString(), dueAt, reminderAt,
      deadlineRevision: 1,
      deadlineRevisions: [{ revision: 1, dueAt, reminderAt, policyVersion: start.policyVersion, calendarVersion: start.calendarVersion, rule: structuredClone(start.rule), changedAt: new Date(at).toISOString(), operationId: event.operationId, reason: 'Initial availability' }],
    };
    result.steps.push(step);
    startedInstanceIds.push(step.instanceId);
  }
  result.events.push({ ...structuredClone(event), at: new Date(at).toISOString(), payloadFingerprint: fingerprint, startedInstanceIds });
  result.updatedAt = new Date(at).toISOString();
  result.revision = (document.revision ?? 0) + 1;
  return result;
}

export function getSlaSummary(document: SlaTrackingDocument, asOf: string, calendars: SlaCalendars): SlaSummary {
  const now = parseUtcInstant(asOf);
  const summary: SlaSummary = { requestId: document.requestId, evaluatedAt: new Date(now).toISOString(), activeCount: 0, completedOnTimeCount: 0, completedLateCount: 0, cancelledCount: 0, unavailableCount: 0, hasActiveBreach: false, nextDueAt: null, steps: [] };
  for (const step of document.steps) {
    let metrics = step.metrics ?? null;
    let unavailableReason: string | undefined = step.metricsUnavailableReason;
    if (step.status === 'active') {
      summary.activeCount++;
      if (now > parseUtcInstant(step.dueAt)) summary.hasActiveBreach = true;
      if (summary.nextDueAt === null || step.dueAt < summary.nextDueAt) summary.nextDueAt = step.dueAt;
      try {
        metrics = calculateSlaMetrics(step.startedAt, step.dueAt, asOf, calendarFor(step.calendarVersion, document.siteId, calendars));
      } catch (error) {
        unavailableReason = error instanceof Error ? error.message : 'SLA metrics unavailable.';
      }
    } else if (step.status === 'cancelled') summary.cancelledCount++;
    else if (step.outcome === 'completed_late') summary.completedLateCount++;
    else summary.completedOnTimeCount++;
    if (unavailableReason) summary.unavailableCount++;
    summary.steps.push({ instanceId: step.instanceId, stepKey: step.stepKey, cycle: step.cycle, status: step.status, outcome: step.outcome, dueAt: step.dueAt, responsibleContacts: structuredClone(step.responsibleContacts), metrics: metrics ? structuredClone(metrics) : null, ...(unavailableReason ? { unavailableReason } : {}) });
  }
  return summary;
}
