import { DataverseError } from '../dataverse/dataverseClient.js';

type Row = Record<string, unknown>;
export type SignatureSection = 'prepare' | 'confirm' | 'hoc';
const normalize = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const same = (left: unknown, right: unknown) => Boolean(normalize(left)) && normalize(left) === normalize(right);

/** A persisted signature row has no section column. The guarded workflow event
 * records which section the authenticated actor explicitly signed. */
export function signatureSectionForRequest(requestId: string, siteId: string, rawTracking: unknown, signature: Row): SignatureSection | null | undefined {
  if (normalize(signature.gcp_name) === 'hoc') return 'hoc';
  if (rawTracking === undefined || rawTracking === null || rawTracking === '') return undefined;
  let document: Row;
  try {
    if (typeof rawTracking !== 'string') throw new Error('Invalid document');
    document = JSON.parse(rawTracking) as Row;
    if (!document || document.schemaVersion !== 1 || document.requestId !== requestId || document.siteId !== siteId || !Array.isArray(document.events)) throw new Error('Invalid document');
  } catch { throw new DataverseError('SLA signature section evidence could not be verified.', 503); }
  if (!same(signature._gcp_request_value, requestId) || !normalize(signature._gcp_signatory_value)) return null;
  const sections = new Set<SignatureSection>();
  for (const raw of document.events as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const event = raw as Row;
    const evidence = event.evidence;
    if (event.type !== 'signature' || !evidence || typeof evidence !== 'object') continue;
    const value = evidence as Row;
    if (!same(value.signatureId, signature.gcp_signatureid) || !same(value.signatoryContactId, signature._gcp_signatory_value) || !same(event.actorContactId, value.signatoryContactId)) continue;
    if (value.signatureSection === 'prepare' || value.signatureSection === 'confirm') sections.add(value.signatureSection);
  }
  // Conflicting section claims cannot be used as saved completion evidence.
  return sections.size === 1 ? [...sections][0] : null;
}
