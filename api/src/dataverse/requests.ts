// Read-side access to gcp_request for building notification placeholder data.
// Fetches the record app-only WITH formatted-value annotations so choice/lookup
// columns resolve to their display labels (status, type, decision code, verifier
// name, etc.) without us hardcoding the choice maps on the server.

import { dvGet } from './dataverseClient.js';
import { resolveEmailRequestNumber } from '../email/requestReference.js';
import { isSlaEnabledForPortal } from '../sla/portalScope.js';
import type { SlaNotification, SlaTrackingDocument } from '../sla/types.js';

// Annotation name as it appears in the `odata.include-annotations` Prefer value
// — NO leading `@`. The `@` only prefixes the annotation when it suffixes a
// property in the RESPONSE (e.g. `gcp_requeststatus@OData...FormattedValue`).
// Putting the `@` in the Prefer header makes Dataverse match nothing and return
// no formatted values at all.
const FV_ANNOTATION = 'OData.Community.Display.V1.FormattedValue';
const FV = `@${FV_ANNOTATION}`;
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface RequestNotificationData {
  /** Token → value map consumed by renderTemplate. */
  data: Record<string, string>;
  /** Requester email (gcp_requestoremail), for the 'requester' recipient role. */
  requesterEmail: string;
  document?: SlaTrackingDocument;
}

export interface RequestNotificationOptions {
  includeSlaTracking?: boolean;
  document?: SlaTrackingDocument;
  notification?: SlaNotification;
}

const SELECT = [
  'gcp_requestid',
  'gcp_requesttitle',
  'gcp_requestoremail',
  'gcp_reviewno',
  'gcp_submittedon',
  'gcp_lastupdateddate',
  'gcp_requeststatus',
  'gcp_category',
  'gcp_mattertype',
  'gcp_type',
  'gcp_outcome',
  'gcp_decisioncode',
  'gcp_verifier_comment',
  'gcp_verifydate',
  'gcp_reviewdate',
  '_gcp_requestorname_value',
  '_gcp_verified_by_value',
  '_gcp_reviewedby_value',
].join(',');

const fmtDate = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleString('en-MY', {
    timeZone: 'Asia/Kuala_Lumpur',
    dateStyle: 'full',
    timeStyle: 'short',
  })} (MYT)`;
};

/**
 * Load the gcp_request record and project it into the placeholder data map +
 * requester email. `spaBaseUrl` is used to build the {{viewLink}} deep link.
 */
export const getRequestForNotification = async (
  recordId: string,
  spaBaseUrl: string,
  options: RequestNotificationOptions = {}
): Promise<RequestNotificationData> => {
  if (!GUID_RE.test(recordId)) {
    throw new Error('Invalid recordId: expected a GUID');
  }
  const includeSla = options.includeSlaTracking === true && isSlaEnabledForPortal(spaBaseUrl);
  const r = await dvGet<Record<string, unknown>>(
    `gcp_requests(${recordId})?$select=${SELECT}${includeSla ? ',gcp_slatrackingjson' : ''}`,
    { Prefer: `odata.include-annotations="${FV_ANNOTATION}"` }
  );

  const s = (key: string): string => {
    const v = r[key];
    return v == null ? '' : String(v);
  };
  const formatted = (key: string): string => s(`${key}${FV}`);
  const requesterEmail = s('gcp_requestoremail').trim().toLowerCase();

  const data: Record<string, string> = {
    requestName: s('gcp_requesttitle'),
    requestType: formatted('gcp_mattertype') || formatted('gcp_type'),
    requestNumber: resolveEmailRequestNumber(r.gcp_reviewno),
    requestCategory: formatted('gcp_category'),
    requestStatus: formatted('gcp_requeststatus'),
    requestorName: formatted('_gcp_requestorname_value'),
    requestorEmail: requesterEmail,
    submissionDate: fmtDate(s('gcp_submittedon')),
    resubmissionDate: fmtDate(s('gcp_lastupdateddate')),
    viewLink: spaBaseUrl ? `${spaBaseUrl}/requests/${encodeURIComponent(recordId)}` : '',
    verifierName: formatted('_gcp_verified_by_value'),
    verifierComment: s('gcp_verifier_comment'),
    verifyDate: fmtDate(s('gcp_verifydate')),
    reviewerName: formatted('_gcp_reviewedby_value'),
    decisionCode: formatted('gcp_decisioncode'),
    outcome: formatted('gcp_outcome'),
    reviewDate: fmtDate(s('gcp_reviewdate')),
  };

  let document = options.document;
  if (includeSla && typeof r.gcp_slatrackingjson === 'string' && r.gcp_slatrackingjson) {
    const parsed = JSON.parse(r.gcp_slatrackingjson) as SlaTrackingDocument;
    if (parsed.schemaVersion !== 1 || parsed.requestId !== recordId || !Array.isArray(parsed.steps) || !Array.isArray(parsed.notifications)) throw new Error('Invalid SLA notification document.');
    document = parsed;
  }
  const notice = options.notification;
  if (document && notice && document.requestId === recordId && document.notifications.some(item => item.id === notice.id)) {
    // Wording/deadline is frozen in the committed intent; a newer policy is irrelevant here.
    Object.assign(data, notice.payload ?? {});
  }
  return { data, requesterEmail, ...(document ? { document } : {}) };
};
