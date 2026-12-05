import type { SlaContactSnapshot, SlaStepKey } from './types.js';

export interface SlaAssignmentContext {
  requester: SlaContactSnapshot | null;
  verifiers: SlaContactSnapshot[];
  reviewers: SlaContactSnapshot[];
  prepared: SlaContactSnapshot[];
  confirmed: SlaContactSnapshot[];
  hocs: SlaContactSnapshot[];
  endorsers: SlaContactSnapshot[];
  slotReviewerIds?: string[] | null;
}

/** Role pools are the explicitly confirmed business responsibility source.
 * A populated slot narrows notification recipients, not review authorization.
 * An attendee losing eligibility never triggers an unrelated role broadcast. */
export const resolveSlaResponsibility = (step: SlaStepKey, context: SlaAssignmentContext): SlaContactSnapshot[] => {
  let contacts: SlaContactSnapshot[];
  switch (step) {
    case 'verifier_approval': contacts = context.verifiers; break;
    case 'engagement_booking':
    case 'requester_resubmission': contacts = context.requester ? [context.requester] : []; break;
    case 'reviewer_approval':
    case 'reviewer_rereview':
    case 'acknowledgement': {
      const selected = context.slotReviewerIds?.map(id => id.toLowerCase());
      contacts = selected != null ? context.reviewers.filter(contact => selected.includes(contact.contactId.toLowerCase())) : context.reviewers;
      break;
    }
    case 'prepare_signature': contacts = context.prepared; break;
    case 'confirm_signature': contacts = context.confirmed; break;
    case 'hoc_acceptance': contacts = context.hocs; break;
    case 'endorsement': contacts = context.endorsers; break;
  }
  return [...new Map(contacts.map(contact => [contact.contactId.toLowerCase(), { ...contact, contactId: contact.contactId.toLowerCase() }])).values()];
};
