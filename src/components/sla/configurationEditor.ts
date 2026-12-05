import { slaStages, type SlaConfiguration, type SlaPolicy, type SlaStepKey } from '../../types/sla.ts';
import { matterChoices } from '../../data/matterChoices.ts';
import { requestCategoryChoices } from '../../data/requestChoices.ts';

/** Configuration guidance only. Actual committed workflow events authorize/start clocks. */
export function getSlaStageApplicability(scope: Pick<SlaPolicy, 'category' | 'matter'>): { normal: SlaStepKey[]; conditional: SlaStepKey[]; invalidScope: boolean } {
  const category = requestCategoryChoices.find(choice => choice.value === scope.category);
  const matters = matterChoices.filter(matter => (scope.matter === null || matter.value === scope.matter)
    && (scope.category === null || matter.channel === category?.label.toLowerCase()));
  if (!matters.length) return { normal: [], conditional: [], invalidScope: true };
  const normal = new Set<SlaStepKey>(['verifier_approval']);
  const conditional = new Set<SlaStepKey>();
  for (const matter of matters) {
    if (matter.code === 'CPR') continue;
    conditional.add('requester_resubmission');
    conditional.add('reviewer_rereview');
    const engagement = ['PBL', 'JVP', 'ST/SP', 'PCCA', 'PP', 'VAP'].includes(matter.code)
      || (matter.code === 'Others' && matter.channel === 'gcpc');
    const later = engagement ? normal : conditional;
    if (engagement) { normal.add('engagement_booking'); normal.add('reviewer_approval'); }
    later.add('prepare_signature'); later.add('confirm_signature'); later.add('hoc_acceptance');
    if (matter.channel === 'gcp') normal.add('acknowledgement');
    else later.add('endorsement');
  }
  return {
    normal: slaStages.filter(stage => normal.has(stage.key)).map(stage => stage.key),
    conditional: slaStages.filter(stage => conditional.has(stage.key) && !normal.has(stage.key)).map(stage => stage.key),
    invalidScope: false,
  };
}

export function getUnavailableEnabledSlaRules(policy: Pick<SlaPolicy, 'category' | 'matter' | 'rules'>) {
  const { normal, conditional } = getSlaStageApplicability(policy);
  const available = new Set([...normal, ...conditional]);
  return policy.rules.filter(rule => rule.enabled && !available.has(rule.stepKey));
}

/** The editable document and concurrency token must come from the same read. */
export const pinConfigurationRevision = (record: SlaConfiguration): SlaConfiguration => structuredClone(record);

export const configurationSaveIdentity = (selected: SlaConfiguration | null): { id?: string; expectedVersion?: string } =>
  selected ? { id: selected.id, expectedVersion: selected.etag } : {};

export function isConfigurationSelectionStale(selected: SlaConfiguration | null, records: readonly SlaConfiguration[]): boolean {
  if (!selected) return false;
  const current = records.find(record => record.id === selected.id);
  return !current || current.etag !== selected.etag;
}

/** Counts describe available revisions, including historical publications, not active policy heads or live clocks. */
export function getSlaSetupGuidance(records: readonly SlaConfiguration[], loading: boolean) {
  const publishedCalendars = records.filter(record => record.configurationType === 'holidays' && record.status === 'Published').length;
  const publishedPolicies = records.filter(record => record.configurationType === 'policy' && record.status === 'Published').length;
  return { initialEditor: (publishedCalendars ? 'policy' : 'holidays') as 'policy' | 'holidays', publishedCalendars, publishedPolicies, loading };
}

type PublishReadinessInput = {
  selected: SlaConfiguration | null;
  type: 'policy' | 'holidays';
  dirty: boolean;
  stale: boolean;
  loading: boolean;
  saving: boolean;
  siteId: string;
  calendarApproved: boolean;
  policyCalendarVersion: string;
};

export function getSlaPublishReadiness(input: PublishReadinessInput): { canPublish: boolean; reason: string; message: string } {
  const blocked = (reason: string, message: string) => ({ canPublish: false, reason, message });
  if (input.loading) return blocked('loading', 'Wait for saved revisions to finish loading.');
  if (input.saving) return blocked('saving', 'Wait for the current save to finish.');
  if (!input.siteId) return blocked('site-unavailable', 'Reload revisions to restore the site connection.');
  if (input.selected && input.selected.status !== 'Draft') return blocked('immutable-revision', 'This revision is preserved. Create a new draft to make changes.');
  if (input.stale) return blocked('stale-revision', 'Select this revision again to load its latest saved settings.');
  if (!input.selected) return blocked('new-draft', 'Save this new draft before publishing.');
  if (input.dirty) return blocked('unsaved-changes', 'Save your changes before publishing.');
  if (input.type === 'holidays' && !input.calendarApproved) return blocked('calendar-unapproved', 'Confirm the calendar is approved, then save the draft before publishing.');
  if (input.type === 'policy' && !input.policyCalendarVersion) return blocked('calendar-required', 'Choose a published holiday calendar, then save the draft before publishing.');
  return { canPublish: true, reason: 'ready', message: 'Saved draft ready to publish. Existing deadlines keep their saved versions.' };
}
