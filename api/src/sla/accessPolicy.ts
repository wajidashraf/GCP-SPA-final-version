import { AuthError } from '../auth/validateToken.js';
import type { WorkflowAction, WorkflowInput, WorkflowRequest } from './workflowService.js';

export interface WorkflowAccess {
  contactId: string;
  active: boolean;
  roles: string[];
  adminRole: string;
  companyId: string | null;
  prepared: boolean;
  confirmed: boolean;
}

/** Authorization uses only the server-loaded contact, site roles and roster. */
export function authorizeWorkflowAccess(action: WorkflowAction, request: WorkflowRequest, input: WorkflowInput, access: WorkflowAccess): void {
  const roles = new Set(access.roles.map(role => role.toLowerCase()));
  const has = (role: string) => roles.has(role.toLowerCase());
  const admin = has(access.adminRole);
  const owner = typeof request.row._gcp_requestorname_value === 'string' && request.row._gcp_requestorname_value.toLowerCase() === access.contactId.toLowerCase();
  const company = typeof request.row._gcp_company_value === 'string' && access.companyId !== null && request.row._gcp_company_value.toLowerCase() === access.companyId.toLowerCase();
  const hoc = admin || (has('HOC') && company);
  let allowed = false;
  switch (action) {
    case 'finalize_submission':
    case 'resubmit': allowed = owner || admin || has('Reviewer') || has('Verifier'); break;
    case 'booking_created':
    case 'booking_rescheduled':
    case 'booking_cancelled': allowed = owner || admin; break;
    case 'verify': allowed = admin || has('Verifier'); break;
    case 'review':
    case 'save_review_comments':
    case 'complete_review':
    case 'acknowledgement': allowed = admin || has('Reviewer'); break;
    case 'endorsement': allowed = admin || has('Endorser'); break;
    case 'acceptance': allowed = hoc; break;
    case 'signature': allowed = input.section === 'hoc' ? hoc : input.section === 'prepare' ? access.prepared : input.section === 'confirm' && access.confirmed; break;
  }
  if (!access.active || !allowed) throw new AuthError('You are not authorized to perform this workflow action.', 403);
}
