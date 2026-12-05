export const SLA_STEP_KEYS = [
  'verifier_approval', 'engagement_booking', 'reviewer_approval',
  'requester_resubmission', 'reviewer_rereview', 'prepare_signature',
  'confirm_signature', 'hoc_acceptance', 'acknowledgement', 'endorsement',
] as const;

export type SlaStepKey = typeof SLA_STEP_KEYS[number];

export interface SlaDuration {
  amount: number;
  unit: 'days' | 'hours';
  basis: 'business';
}

export interface SlaRule {
  stepKey: SlaStepKey;
  enabled: boolean;
  duration: SlaDuration;
  reminder: { enabled: boolean; hoursBeforeDue: number };
  breachEmail: boolean;
}

export interface SlaPolicy {
  schemaVersion: 1;
  version: string;
  siteId: string;
  category: number | null;
  matter: number | null;
  calendarVersion: string;
  rules: SlaRule[];
}

export interface BusinessCalendar {
  schemaVersion: 1;
  version: string;
  siteId: string;
  timeZone: 'Asia/Kuala_Lumpur';
  coverageStart: string;
  coverageEnd: string;
  holidays: { date: string; name: string }[];
  weekendDays: [0, 6];
  approved: boolean;
}

export interface SlaContactSnapshot {
  contactId: string;
  displayName?: string;
  email?: string;
}

export interface SlaMetrics {
  evaluatedAt: string;
  actualBusinessMinutes: number;
  exceededBusinessMinutes: number;
  elapsedOverdueMinutes: number;
  isLate: boolean;
}

export interface SlaDeadlineRevision {
  revision: number;
  dueAt: string;
  reminderAt: string | null;
  policyVersion: string;
  calendarVersion: string;
  rule: SlaRule;
  changedAt: string;
  operationId: string;
  reason: string;
  wasBreached?: boolean;
  breachedAt?: string;
}

export interface SlaStepStart {
  instanceId: string;
  stepKey: SlaStepKey;
  cycle: number;
  assignmentGeneration: string;
  responsibleContacts: SlaContactSnapshot[];
  policyVersion: string;
  calendarVersion: string;
  rule: SlaRule;
}

export interface SlaStepInstance extends SlaStepStart {
  status: 'active' | 'completed' | 'cancelled';
  startedAt: string;
  dueAt: string;
  reminderAt: string | null;
  deadlineRevision: number;
  deadlineRevisions: SlaDeadlineRevision[];
  completedAt?: string;
  cancelledAt?: string;
  completedByContactId?: string;
  cancellationReason?: string;
  signatureId?: string;
  outcome?: 'completed_on_time' | 'completed_late' | 'cancelled';
  metrics?: SlaMetrics;
  metricsUnavailableReason?: string;
  everBreached?: boolean;
  breachedAt?: string;
}

export interface SlaDeadlineChange {
  instanceId: string;
  policyVersion: string;
  calendarVersion: string;
  rule: SlaRule;
  reason: string;
}

export interface SlaEvent {
  operationId: string;
  type: string;
  at: string;
  actorContactId?: string;
  completeInstanceIds?: string[];
  cancelInstanceIds?: string[];
  signatureReferences?: Record<string, string>;
  reason?: string;
  evidence?: Record<string, string | number | boolean | null>;
  deadlineChanges?: SlaDeadlineChange[];
}

export interface SlaRecordedEvent extends SlaEvent {
  payloadFingerprint: string;
  startedInstanceIds: string[];
}

export interface SlaNotification {
  id: string;
  instanceId: string;
  deadlineRevision: number;
  kind: 'reminder' | 'breach' | 'lifecycle';
  contactId: string;
  audience?: string;
  eventId?: string;
  eventKey?: string;
  actionStepKey?: SlaStepKey;
  /** Committed action/deadline wording; never recomputed from a later policy. */
  payload?: Record<string, string>;
  dueAt: string;
  status: 'pending' | 'leased' | 'accepted' | 'unknown' | 'failed' | 'suppressed';
  attempts: number;
  createdAt: string;
  leaseId?: string;
  leaseExpiresAt?: string;
  leaseUntil?: string;
  nextAttemptAt?: string;
  lastAttemptAt?: string;
  acceptedAt?: string;
  errorCode?: string;
  error?: string;
  suppressionReason?: string;
}

export interface SlaTrackingDocument {
  schemaVersion: 1;
  revision: number;
  requestId: string;
  siteId: string;
  enrolledAt: string;
  updatedAt: string;
  steps: SlaStepInstance[];
  events: SlaRecordedEvent[];
  notifications: SlaNotification[];
}

export interface SlaStepSummary {
  instanceId: string;
  stepKey: SlaStepKey;
  cycle: number;
  status: SlaStepInstance['status'];
  outcome?: SlaStepInstance['outcome'];
  dueAt: string;
  responsibleContacts: SlaContactSnapshot[];
  metrics: SlaMetrics | null;
  unavailableReason?: string;
}

export interface SlaSummary {
  requestId: string;
  evaluatedAt: string;
  activeCount: number;
  completedOnTimeCount: number;
  completedLateCount: number;
  cancelledCount: number;
  unavailableCount: number;
  hasActiveBreach: boolean;
  nextDueAt: string | null;
  steps: SlaStepSummary[];
}

export type SlaCalendars = Record<string, BusinessCalendar>;
