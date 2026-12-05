// src/shared/services/signatureService.ts
// Signature reads and helpers. Workflow reads use fresh authorized server
// evidence; creation and confirmation use an atomic server action that derives
// the actor and validates the assigned signature section. Same-origin access is
// retained for read-only legacy history and saved-image discovery.

import {
  buildODataQuery,
  escapeODataString,
  includeFormattedValues,
  powerPagesFetch,
} from '../powerPagesApi.ts';
import type { ODataListResponse } from '../powerPagesApi.ts';
import { collectRequestPages } from '../requestHistory.ts';
import { executeWorkflowAction, loadWorkflowSignatures } from '../workflowApi.ts';

const ENTITY_SET = 'gcp_signatures';
const BASE_URL = `/_api/${ENTITY_SET}`;

type GcpSignatureEntity = {
  gcp_signatureid: string;
  gcp_name: string | null;
  gcp_signurl: string | null;
  createdon: string | null;
  _gcp_signatory_value?: string | null;
  _gcp_request_value?: string | null;
  '_gcp_signatory_value@OData.Community.Display.V1.FormattedValue'?: string | null;
};

type GcpSignature = {
  id: string;
  requestId: string | null;
  signatoryEmail: string | null;
  signatoryContactId: string | null;
  signatoryName: string | null;
  signUrl: string | null;
  createdOn: string | null;
  /** Undefined is a legacy untracked row; null is unverified tracked evidence. */
  section?: 'prepare' | 'confirm' | 'hoc' | null;
};

type CreateSignatureInput = {
  requestId: string;
  signatoryEmail: string;
  signatoryContactId: string | null;
  signUrl: string;
  section?: 'prepare' | 'confirm' | 'hoc';
  existingSignatureId?: string;
};

type ReusableSignatureInput = {
  requestId: string;
  signatoryEmail: string;
  signatoryContactId: string | null;
};

type ConfirmReusableSignatureResult = {
  signatureId: string | null;
  alreadySigned: boolean;
};

type SignatureBoxState = 'signed' | 'reusable' | 'empty';

type SignatureConfirmationIo = {
  listForRequest: (requestId: string) => Promise<GcpSignature[]>;
  create: (input: CreateSignatureInput) => Promise<string>;
};

const GUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const isGuid = (v: string | null | undefined): v is string =>
  !!v && GUID_REGEX.test(v);

const normalizeSignatoryEmail = (email: string): string =>
  email.trim().toLowerCase();

type ResolvedSignatureIdentity = {
  kind: 'email' | 'hoc';
  storageKey: string;
  contactId: string | null;
};

const resolveSignatureIdentity = (
  signatoryEmail: string,
  signatoryContactId: string | null,
): ResolvedSignatureIdentity => {
  const normalized = normalizeSignatoryEmail(signatoryEmail);
  if (normalized === 'hoc') {
    if (!isGuid(signatoryContactId)) {
      throw new Error('A valid signatory contact ID is required for HOC signatures.');
    }
    return {
      kind: 'hoc',
      storageKey: 'HOC',
      contactId: signatoryContactId,
    };
  }
  if (!normalized.includes('@')) {
    throw new Error('A valid signatory email is required.');
  }
  return {
    kind: 'email',
    storageKey: normalized,
    contactId: isGuid(signatoryContactId) ? signatoryContactId : null,
  };
};

const mapSignature = (e: GcpSignatureEntity): GcpSignature => ({
  id: e.gcp_signatureid,
  requestId: e._gcp_request_value ?? null,
  signatoryEmail: e.gcp_name ?? null,
  signatoryContactId: e._gcp_signatory_value ?? null,
  signatoryName:
    e['_gcp_signatory_value@OData.Community.Display.V1.FormattedValue'] ?? null,
  signUrl: e.gcp_signurl ?? null,
  createdOn: e.createdon ?? null,
});

const isUsableSignature = (
  signature: GcpSignature | null | undefined,
): signature is GcpSignature & { signUrl: string } =>
  Boolean(signature?.signUrl?.trim());

const findLatestUsableSignature = (
  signatures: readonly GcpSignature[],
): GcpSignature | null => signatures.find(isUsableSignature) ?? null;

/** Editable acceptance needs this actor's signature; read-only views retain history. */
const selectHocSignature = (
  signatures: readonly GcpSignature[],
  actorContactId?: string | null,
): GcpSignature | null => {
  if (actorContactId !== undefined && !isGuid(actorContactId)) return null;
  return signatures.find(signature =>
    normalizeSignatoryEmail(signature.signatoryEmail ?? '') === 'hoc' &&
    (signature.section === undefined || signature.section === 'hoc') &&
    isUsableSignature(signature) &&
    (actorContactId === undefined || signature.signatoryContactId?.toLowerCase() === actorContactId.toLowerCase()),
  ) ?? null;
};

const getSignatureBoxState = (
  currentSignature: GcpSignature | undefined,
  reusableSignature: GcpSignature | null,
): SignatureBoxState => {
  if (isUsableSignature(currentSignature)) return 'signed';
  if (isUsableSignature(reusableSignature)) return 'reusable';
  return 'empty';
};

const SIGNATURE_SELECT = [
  'gcp_signatureid',
  'gcp_name',
  'gcp_signurl',
  'createdon',
  '_gcp_signatory_value',
  '_gcp_request_value',
] as const;

const buildLatestReusableSignatureQuery = (
  input: ReusableSignatureInput,
): string => {
  if (!isGuid(input.requestId)) {
    throw new Error('A valid request ID is required.');
  }
  const identity = resolveSignatureIdentity(
    input.signatoryEmail,
    input.signatoryContactId,
  );
  const escapedKey = escapeODataString(identity.storageKey);
  const identityFilter = identity.kind === 'hoc'
    ? `(_gcp_signatory_value eq ${identity.contactId} and gcp_name eq '${escapedKey}')`
    : identity.contactId
      // HOC evidence is a separate identity. Do not offer an image the ordinary
      // signature action will reject; its own email-only legacy fallback stays valid.
      ? `((_gcp_signatory_value eq ${identity.contactId} and (gcp_name eq null or gcp_name ne 'HOC')) or (_gcp_signatory_value eq null and gcp_name eq '${escapedKey}'))`
      : `gcp_name eq '${escapedKey}'`;

  return buildODataQuery({
    select: SIGNATURE_SELECT,
    filter: `_gcp_request_value ne ${input.requestId} and gcp_signurl ne null and gcp_signurl ne '' and ${identityFilter}`,
    orderby: 'createdon desc',
    // A small defensive window skips malformed legacy rows whose URL contains
    // only whitespace while keeping this identity-scoped query inexpensive.
    top: 10,
  });
};

// ── List ────────────────────────────────────────────────────────────────────

const listSignaturesForRequest = async (
  requestId: string,
): Promise<GcpSignature[]> => {
  if (!isGuid(requestId)) throw new Error('A valid request ID is required.');
  return loadWorkflowSignatures(requestId);
};

/** Read-only legacy history access; workflow decisions use the fresh scoped service above. */
const listSignatureHistoryForRequest = async (requestId: string): Promise<GcpSignature[]> => {
  if (!isGuid(requestId)) throw new Error('A valid request ID is required.');
  const query = buildODataQuery({ select: SIGNATURE_SELECT, filter: `_gcp_request_value eq ${requestId}`, orderby: 'createdon asc' });
  return collectRequestPages(async nextLink => {
    const response = await powerPagesFetch<ODataListResponse<GcpSignatureEntity>>(
      nextLink ?? `${BASE_URL}${query}`, { method: 'GET', headers: includeFormattedValues() },
    );
    if (!response || !Array.isArray(response.value)) throw new Error('Signature history returned an invalid response. Retry loading the history.');
    return { items: response.value.map(mapSignature), nextLink: response['@odata.nextLink'] };
  });
};

const listLatestReusableSignature = async (
  input: ReusableSignatureInput,
): Promise<GcpSignature | null> => {
  const query = buildLatestReusableSignatureQuery(input);
  const res = await powerPagesFetch<ODataListResponse<GcpSignatureEntity>>(
    `${BASE_URL}${query}`,
    { method: 'GET', headers: includeFormattedValues() },
  );
  return findLatestUsableSignature((res?.value ?? []).map(mapSignature));
};

// ── Create ──────────────────────────────────────────────────────────────────

const createSignature = async (
  input: CreateSignatureInput,
): Promise<string> => {
  const result = await saveSignatureAction(input);
  return result.signatureId!;
};

const saveSignatureAction = async (input: CreateSignatureInput) => {
  if (!input.section) throw new Error('The signature section must be selected before signing.');
  return executeWorkflowAction(input.requestId, 'signature', {
    section: input.section,
    ...(input.existingSignatureId ? { existingSignatureId: input.existingSignatureId } : { signUrl: input.signUrl }),
  });
};

const confirmReusableSignature = async (
  input: CreateSignatureInput,
  io?: SignatureConfirmationIo,
): Promise<ConfirmReusableSignatureResult> => {
  if (!io) {
    if (!input.existingSignatureId) throw new Error('The saved signature identity is required for confirmation.');
    const result = await saveSignatureAction(input);
    return { signatureId: result.signatureId!, alreadySigned: result.duplicate };
  }
  const identity = resolveSignatureIdentity(
    input.signatoryEmail,
    input.signatoryContactId,
  );
  const existing = (await io.listForRequest(input.requestId)).find(
    (signature) => {
      if (input.section && signature.section !== undefined && signature.section !== input.section) return false;
      if (!isUsableSignature(signature)) return false;
      if (signature.signatoryEmail == null) return false;
      const keyMatches =
        normalizeSignatoryEmail(signature.signatoryEmail) ===
        normalizeSignatoryEmail(identity.storageKey);
      if (!keyMatches) return false;
      return identity.kind === 'hoc'
        ? signature.signatoryContactId?.toLowerCase() ===
            identity.contactId?.toLowerCase()
        : true;
    },
  );
  if (existing) {
    return { signatureId: existing.id, alreadySigned: true };
  }

  const signatureId = await io.create({
    ...input,
    signatoryEmail: identity.storageKey,
    signatoryContactId: identity.contactId,
  });
  return { signatureId, alreadySigned: false };
};

// ── Complete Review ─────────────────────────────────────────────────────────
// Moves the request from Pending Review (5) → Complete Review (6).
// Only admin/reviewer roles should call this after signature thresholds are met.

const completeReview = async (requestId: string): Promise<void> => {
  await executeWorkflowAction(requestId, 'complete_review', {});
};

export {
  listSignaturesForRequest,
  listSignatureHistoryForRequest,
  listLatestReusableSignature,
  buildLatestReusableSignatureQuery,
  createSignature,
  confirmReusableSignature,
  isUsableSignature,
  findLatestUsableSignature,
  selectHocSignature,
  getSignatureBoxState,
  completeReview,
  ENTITY_SET as SIGNATURE_ENTITY_SET,
};
export type {
  GcpSignature,
  CreateSignatureInput,
  ReusableSignatureInput,
  ConfirmReusableSignatureResult,
  SignatureConfirmationIo,
  SignatureBoxState,
};
