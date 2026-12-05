export const slaStages = [
  { key: 'verifier_approval', label: 'Verifier approval', help: 'Starts after complete submission; one shared stage for the site’s Verifiers.' },
  { key: 'engagement_booking', label: 'Engagement booking', help: 'Starts when the request is ready for engagement; ends at the first successful booking.' },
  { key: 'reviewer_approval', label: 'Reviewer approval', help: 'Starts after a successful booking and reviewer assignment, even when booking tracking is disabled.' },
  { key: 'requester_resubmission', label: 'Requester resubmission', help: 'Tracks corrections until successful resubmission.' },
  { key: 'reviewer_rereview', label: 'Reviewer re-review', help: 'A separate review cycle after successful resubmission.' },
  { key: 'prepare_signature', label: 'Prepare signature', help: 'A separate deadline for each assigned Prepare signatory when signing becomes available.' },
  { key: 'confirm_signature', label: 'Confirm signature', help: 'A separate deadline for each assigned Confirm signatory; runs independently of Prepare.' },
  { key: 'hoc_acceptance', label: 'HOC acceptance', help: 'Tracks the required final acceptance action when it becomes available.' },
  { key: 'acknowledgement', label: 'Acknowledgement letter', help: 'Applies only when the acknowledgement action is available on the request’s route.' },
  { key: 'endorsement', label: 'Endorsement letter', help: 'Applies only when the endorsement action is available on the request’s route.' },
] as const;

export type SlaStepKey = (typeof slaStages)[number]['key'];
export type SlaRule = {
  stepKey: SlaStepKey;
  enabled: boolean;
  duration: { amount: number; unit: 'days' | 'hours'; basis: 'business' };
  reminder: { enabled: boolean; hoursBeforeDue: number };
  breachEmail: boolean;
};
export type SlaPolicy = {
  schemaVersion: 1;
  version: string;
  siteId: string;
  category: number | null;
  matter: number | null;
  calendarVersion: string;
  rules: SlaRule[];
};
export type SlaCalendar = {
  schemaVersion: 1;
  version: string;
  siteId?: string;
  timeZone: 'Asia/Kuala_Lumpur';
  coverageStart: string;
  coverageEnd: string;
  holidays: Array<{ date: string; name: string }>;
  weekendDays: [0, 6];
  approved: boolean;
};
type ConfigurationBase = {
  id: string;
  name: string;
  version: number;
  status: 'Draft' | 'Published' | 'Retired';
  etag: string;
  publishedOn?: string | null;
};
export type SlaConfiguration = ConfigurationBase & (
  { configurationType: 'policy'; document: SlaPolicy } |
  { configurationType: 'holidays'; document: SlaCalendar }
);
export type SlaConfigurationInput = {
  action: 'save-draft' | 'publish';
  id?: string;
  expectedVersion?: string;
  name: string;
} & (
  { configurationType: 'policy'; document: SlaPolicy } |
  { configurationType: 'holidays'; document: SlaCalendar }
);
export type SlaInstanceSummary = {
  instanceId: string;
  stepKey: SlaStepKey;
  responsibleContactId?: string | null;
  responsibleName?: string | null;
  groupLabel?: string | null;
  state: string;
  startedAt: string;
  dueAt: string | null;
  completedAt?: string | null;
  completedLate?: boolean;
  actualBusinessHours?: number;
  exceededBusinessHours?: number;
  breached: boolean;
};
export type SlaRequestSummary = {
  requestId: string;
  trackingState: 'not_tracked' | 'tracked' | 'unavailable';
  active: SlaInstanceSummary[];
  history: SlaInstanceSummary[];
  historicalBreachCount: number;
  error?: string;
};
export type SlaSummariesResponse = { ok: true; serverNow: string; requests: SlaRequestSummary[] };
