import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import { AuthError, validateToken, type CallerIdentity } from '../auth/validateToken.js';
import { assertBookingPortalMapping } from '../booking/engagementBookingHandler.js';
import { currentPowerPageSiteId, runForPortal } from '../dataverse/dataverseEnv.js';
import { dvGet, dataverseUrl, DataverseError } from '../dataverse/dataverseClient.js';
import { createRequestStatusIo, requestStatusAccessFilter } from '../dataverse/requestStatuses.js';
import { readBookingCollection } from '../dataverse/engagementBookingIo.js';
import { BookingError } from '../dataverse/engagementBooking.js';
import { assertSlaEnabledForPortal, SlaServiceError } from './portalScope.js';
import { signatureSectionForRequest } from './signatureSections.js';
import { isUsableWorkflowSignatureUrl } from './workflowIo.js';
import type { WorkflowIdentity } from './workflowService.js';
import { getConfiguredSignatureHostname, readSignatureImageFromSharePoint } from '../sharepoint/uploadToSharePoint.js';
import { signatureImageSourceRequestId, type SignatureImageContent } from '../sharepoint/signatureImage.js';

type Row = Record<string, unknown>;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORMATTED = 'OData.Community.Display.V1.FormattedValue';
const REVIEW_FIELDS = [
  'gcp_requestid', 'gcp_requeststatus', 'gcp_outcome', 'gcp_lastupdateddate',
  'gcp_decisioncode', 'gcp_reviewercomments', 'gcp_infoandcriteriaforreview',
  'gcp_verifier_comment', 'gcp_verifydate', '_gcp_verified_by_value', '_gcp_reviewedby_value',
  'gcp_reviewdate', 'gcp_submittedon', 'gcp_acceptancedate', 'gcp_acknowledgementdate', 'gcp_endorsementdate',
  'gcp_reviewconclusioncode1a', 'gcp_reviewconclusioncode1b', 'gcp_reviewconclusioncode1bcomment',
  'gcp_reviewconclusioncode2', 'gcp_reviewconclusioncode3',
  'gcp_acklettertextcontent', 'gcp_endorselettertextcontent',
] as const;
const SIGNATURE_FIELDS = 'gcp_signatureid,gcp_name,gcp_signurl,createdon,_gcp_signatory_value,_gcp_request_value';
const json = (status: number, value: unknown): HttpResponseInit => ({ status, jsonBody: value, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const normalize = (value: unknown): string => typeof value === 'string' ? value.toLowerCase() : '';
const text = (value: unknown): string | null => typeof value === 'string' ? value : null;

export interface WorkflowReadIo {
  /** Returns only a parent allowed by the deployed site's request-read grants. */
  request(requestId: string, identity: WorkflowIdentity): Promise<Row | null>;
  signatures(requestId: string): Promise<Row[]>;
  signatureUrlUsable(value: unknown): boolean | Promise<boolean>;
  signature?(signatureId: string): Promise<Row | null>;
  signatureImage?(url: string, sourceRequestId: string): Promise<SignatureImageContent>;
}

interface ReadIoDependencies {
  access?: ReturnType<typeof createRequestStatusIo>;
  get?: typeof dvGet;
  apiBase?: () => string;
  sharepointHostname?: () => string;
}

export const createWorkflowReadIo = (dependencies: ReadIoDependencies = {}): WorkflowReadIo => {
  const get = dependencies.get ?? dvGet;
  const list = (path: string) => readBookingCollection(path, <T>(value: string) => get<T>(value, { Prefer: `odata.include-annotations="${FORMATTED}"` }), (dependencies.apiBase ?? (() => dataverseUrl('')))());
  const signatureHostname = async () => {
    if (dependencies.sharepointHostname) return dependencies.sharepointHostname();
    return getConfiguredSignatureHostname();
  };
  return {
    signature: async signatureId => {
      if (!GUID.test(signatureId)) throw new SlaServiceError('Provide a valid signature GUID.');
      try { return await get<Row>(`gcp_signatures(${signatureId})?$select=${SIGNATURE_FIELDS}`); }
      catch (error) { if (error instanceof DataverseError && error.status === 404) return null; throw error; }
    },
    signatureImage: readSignatureImageFromSharePoint,
    signatureUrlUsable: async value => isUsableWorkflowSignatureUrl(value, await signatureHostname()),
    request: async (requestId, identity) => {
      if (!GUID.test(requestId) || !GUID.test(identity.contactId) || !GUID.test(identity.siteId)) throw new SlaServiceError('A validated request, contact and site are required.', 403);
      const accessIo = dependencies.access ?? createRequestStatusIo();
      const access = await accessIo.getAccess(identity.contactId, identity.siteId);
      const filter = requestStatusAccessFilter({ ...identity, dataverseUrl: 'pinned' }, access);
      if (filter === null) return null;
      const rows = await list(`gcp_requests?$select=${REVIEW_FIELDS.join(',')},gcp_slatrackingjson&$filter=${encodeURIComponent(`gcp_requestid eq ${requestId}${filter ? ` and (${filter})` : ''}`)}`);
      if (!rows.length) return null;
      if (rows.length !== 1 || normalize(rows[0].gcp_requestid) !== requestId.toLowerCase()) throw new SlaServiceError('The fresh request identity could not be verified.', 502);
      return rows[0];
    },
    signatures: requestId => {
      if (!GUID.test(requestId)) throw new SlaServiceError('A valid request is required.');
      return list(`gcp_signatures?$select=${SIGNATURE_FIELDS}&$filter=_gcp_request_value eq ${requestId}&$orderby=createdon asc,gcp_signatureid asc`);
    },
  };
};

const verifiedParent = async (requestId: string, identity: WorkflowIdentity, io: WorkflowReadIo): Promise<Row> => {
  if (!GUID.test(requestId) || !GUID.test(identity.contactId) || !GUID.test(identity.siteId)) throw new SlaServiceError('A validated request, contact and site are required.', 403);
  const parent = await io.request(requestId, identity);
  if (!parent) throw new SlaServiceError('The request is unavailable.', 404);
  if (normalize(parent.gcp_requestid) !== requestId.toLowerCase() || typeof parent['@odata.etag'] !== 'string' || !/^W\/"[^"\r\n]+"$/.test(parent['@odata.etag'])) throw new SlaServiceError('The fresh request identity and version could not be verified.', 502);
  if (parent.gcp_slatrackingjson !== undefined && parent.gcp_slatrackingjson !== null && parent.gcp_slatrackingjson !== '') {
    // A synthetic ordinary row forces identity validation even if the list is
    // empty or every returned saved image belongs to the HOC section.
    signatureSectionForRequest(requestId, identity.siteId, parent.gcp_slatrackingjson, {});
  }
  return parent;
};

export async function readFreshWorkflowRequest(requestId: string, identity: WorkflowIdentity, io: WorkflowReadIo) {
  const parent = await verifiedParent(requestId, identity, io);
  const projected: Row = { '@odata.etag': parent['@odata.etag'] };
  for (const field of REVIEW_FIELDS) projected[field] = parent[field] ?? null;
  for (const field of ['_gcp_verified_by_value', '_gcp_reviewedby_value']) projected[`${field}@${FORMATTED}`] = parent[`${field}@${FORMATTED}`] ?? null;
  return { ok: true as const, request: projected };
}

/** Never accept a client URL; check both current and reusable source request access. */
export async function readWorkflowSignatureImage(requestId: string, signatureId: string, identity: WorkflowIdentity, io: WorkflowReadIo): Promise<SignatureImageContent> {
  if (!GUID.test(signatureId)) throw new SlaServiceError('Provide a valid signature GUID.');
  await verifiedParent(requestId, identity, io);
  const row = await io.signature?.(signatureId);
  if (!row || normalize(row.gcp_signatureid) !== signatureId.toLowerCase() || !GUID.test(String(row._gcp_request_value ?? '')) || !await io.signatureUrlUsable(row.gcp_signurl)) throw new SlaServiceError('The signature image is unavailable.', 404);
  const sourceId = String(row._gcp_request_value).toLowerCase();
  if (sourceId !== requestId.toLowerCase()) {
    if (normalize(row._gcp_signatory_value) !== identity.contactId.toLowerCase()) throw new SlaServiceError('The signature image is unavailable.', 404);
    await verifiedParent(sourceId, identity, io);
  }
  // A confirmed reuse row belongs to the destination request but still refers
  // to the original image folder. That source must independently be readable.
  const assetSourceId = signatureImageSourceRequestId(String(row.gcp_signurl));
  if (assetSourceId !== requestId.toLowerCase() && assetSourceId !== sourceId) await verifiedParent(assetSourceId, identity, io);
  if (!io.signatureImage) throw new SlaServiceError('The signature image service is unavailable.', 503);
  return io.signatureImage(String(row.gcp_signurl), assetSourceId);
}

export async function readFreshWorkflowSignatures(requestId: string, identity: WorkflowIdentity, io: WorkflowReadIo) {
  const parent = await verifiedParent(requestId, identity, io);
  const rows = await io.signatures(requestId);
  const signatures = await Promise.all(rows.map(async row => {
    if (!GUID.test(String(row.gcp_signatureid ?? '')) || normalize(row._gcp_request_value) !== requestId.toLowerCase()) throw new SlaServiceError('The saved signature identity could not be verified.', 502);
    return { id: String(row.gcp_signatureid), requestId: text(row._gcp_request_value), signatoryEmail: text(row.gcp_name), signatoryContactId: text(row._gcp_signatory_value),
      signatoryName: text(row[`_gcp_signatory_value@${FORMATTED}`]), signUrl: await io.signatureUrlUsable(row.gcp_signurl) ? text(row.gcp_signurl) : null, createdOn: text(row.createdon),
      section: signatureSectionForRequest(requestId, identity.siteId, parent.gcp_slatrackingjson, row) };
  }));
  return { ok: true as const, requestId, signatures };
}

interface HandlerDependencies {
  authenticate(authorization: string | null): Promise<CallerIdentity>;
  assertMapping(portal: string): void;
  assertEnabled(portal: string): void;
  runForPortal<T>(portal: string, action: () => Promise<T>): Promise<T>;
  identity(caller: CallerIdentity): WorkflowIdentity;
  createIo(): WorkflowReadIo;
}
const defaults: HandlerDependencies = { authenticate: validateToken, assertMapping: assertBookingPortalMapping, assertEnabled: assertSlaEnabledForPortal, runForPortal,
  identity: caller => ({ contactId: caller.contactId.toLowerCase(), siteId: (currentPowerPageSiteId() ?? '').toLowerCase() }), createIo: createWorkflowReadIo };

const createHandler = (kind: 'request' | 'signatures', dependencies: HandlerDependencies) => async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
  try {
    const caller = await dependencies.authenticate(request.headers.get('authorization'));
    dependencies.assertMapping(caller.portalBaseUrl); dependencies.assertEnabled(caller.portalBaseUrl);
    if (request.method !== 'POST') throw new SlaServiceError('Use POST.', 405);
    const body = await request.json() as Row;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'requestId' && !(kind === 'signatures' && key === 'imageSignatureId')) || typeof body.requestId !== 'string' || !GUID.test(body.requestId) || (body.imageSignatureId !== undefined && (typeof body.imageSignatureId !== 'string' || !GUID.test(body.imageSignatureId)))) throw new SlaServiceError('Provide valid request and signature identifiers.');
    return await dependencies.runForPortal(caller.portalBaseUrl, async () => {
      const identity = dependencies.identity(caller); const io = dependencies.createIo();
      if (kind === 'signatures' && typeof body.imageSignatureId === 'string') {
        const image = await readWorkflowSignatureImage(String(body.requestId).toLowerCase(), String(body.imageSignatureId).toLowerCase(), identity, io);
        return { status: 200, body: image.bytes, headers: { 'Content-Type': image.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } };
      }
      return json(200, kind === 'request' ? await readFreshWorkflowRequest(String(body.requestId).toLowerCase(), identity, io) : await readFreshWorkflowSignatures(String(body.requestId).toLowerCase(), identity, io));
    });
  } catch (error) {
    if (error instanceof AuthError || error instanceof SlaServiceError || error instanceof BookingError) return json(error.status, { ok: false, error: error.message });
    if (error instanceof DataverseError) return json(502, { ok: false, error: 'The current workflow evidence could not be verified. Reload before trying again.' });
    context.error('Fresh workflow read failed', error instanceof Error ? error.name : 'Unknown error');
    return json(500, { ok: false, error: 'The workflow read service is unavailable.' });
  }
};

export const createFreshWorkflowRequestHandler = (dependencies: HandlerDependencies = defaults) => createHandler('request', dependencies);
export const createFreshWorkflowSignaturesHandler = (dependencies: HandlerDependencies = defaults) => createHandler('signatures', dependencies);
