import type { GcpSignature } from './services/signatureService.ts';
import type { GcpRequestEntity } from '../types/request';
import { outcomeChoices, requestStatusChoices } from '../data/requestChoices.ts';
import { parseChoiceValue } from '../data/types.ts';

export type WorkflowInputs = {
  finalize_submission: Record<string, never>;
  verify: { status: number; comment: string };
  resubmit: Record<string, never>;
  review: { decisionCode: number; infoAndCriteria?: string | null; ifMatch: string };
  save_review_comments: { reviewerComments: string; ifMatch: string };
  complete_review: Record<string, never>;
  acceptance: { code: string };
  acknowledgement: { text: string };
  endorsement: { text: string };
  signature: { section: 'prepare' | 'confirm' | 'hoc'; signUrl?: string; existingSignatureId?: string };
};
export type WorkflowAction = keyof WorkflowInputs;
export type WorkflowResult = { ok: true; requestId: string; signatureId?: string; duplicate: boolean };
type WorkflowBody = { requestId: string; action: WorkflowAction; input: { operationId: string; [key: string]: unknown } };
type WorkflowClientIo = {
  send: (body: WorkflowBody) => Promise<WorkflowResult>;
  newOperationId: () => string;
  onConfirmed: () => void;
};

/** Keep uncertain operations in memory so an explicit retry reconciles the same action. */
export function createWorkflowClient(io: WorkflowClientIo) {
  const operations = new Map<string, { id: string; pending?: Promise<WorkflowResult> }>();
  return async function execute<K extends WorkflowAction>(requestId: string, action: K, input: WorkflowInputs[K]): Promise<WorkflowResult> {
    // ETags are concurrency preconditions, not a new business intent after a lost response.
    const fields = Object.entries(input).filter(([key, value]) => key !== 'ifMatch' && value !== undefined).sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify([requestId.toLowerCase(), action, fields]);
    let operation = operations.get(key);
    if (operation?.pending) return operation.pending;
    if (!operation) { operation = { id: io.newOperationId() }; operations.set(key, operation); }
    const current = operation;
    const pending = (async () => {
      const result = await io.send({ requestId, action, input: { ...input, operationId: current.id } });
      if (result?.ok !== true || result.requestId?.toLowerCase() !== requestId.toLowerCase() || typeof result.duplicate !== 'boolean' ||
        (action === 'signature' && !result.signatureId)) {
        throw new Error('The action result could not be confirmed. Refresh the request before retrying.');
      }
      operations.delete(key);
      io.onConfirmed();
      return result;
    })();
    current.pending = pending;
    try { return await pending; }
    finally { if (operations.get(key) === current) current.pending = undefined; }
  };
}

async function sendWorkflowAction(body: WorkflowBody): Promise<WorkflowResult> {
  const [{ acquirePortalToken, clearPortalToken }, { uploadConfig }] = await Promise.all([
    import('./portalToken.ts'), import('./uploadConfig.ts'),
  ]);
  if (!uploadConfig.isConfigured) throw new Error('The workflow service is not configured. Contact your administrator.');
  const token = await acquirePortalToken();
  let response: Response;
  try {
    response = await fetch(`${uploadConfig.functionBaseUrl}/api/sla/actions`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Error('The action result could not be confirmed. Refresh this request before retrying the same action.');
  }
  if (response.status === 401) clearPortalToken();
  const result = await response.json().catch(() => null) as (WorkflowResult & { error?: string }) | null;
  if (!response.ok || !result?.ok) throw new Error(result?.error || `The workflow action could not be confirmed (HTTP ${response.status}). Refresh the request before retrying.`);
  return result;
}

export const executeWorkflowAction = createWorkflowClient({
  send: sendWorkflowAction,
  newOperationId: () => crypto.randomUUID(),
  onConfirmed: () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event('gcp:sla-refresh')); },
});

export const finalizeRequestSubmission = async (requestId: string): Promise<void> => {
  await executeWorkflowAction(requestId, 'finalize_submission', {});
};

/** Fresh, authorized signature evidence includes the server-recorded section. */
export async function loadWorkflowSignatures(requestId: string): Promise<GcpSignature[]> {
  const [{ acquirePortalToken, clearPortalToken }, { uploadConfig }] = await Promise.all([
    import('./portalToken.ts'), import('./uploadConfig.ts'),
  ]);
  if (!uploadConfig.isConfigured) throw new Error('The signature service is not configured. Contact your administrator.');
  const token = await acquirePortalToken();
  const response = await fetch(`${uploadConfig.functionBaseUrl}/api/sla/signatures`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId }), cache: 'no-store', signal: AbortSignal.timeout(60_000),
  });
  if (response.status === 401) clearPortalToken();
  const body = await response.json().catch(() => null) as { ok?: boolean; signatures?: GcpSignature[]; error?: string } | null;
  if (!response.ok || !body?.ok || !Array.isArray(body.signatures) || body.signatures.some(row =>
    typeof row.id !== 'string' || row.requestId?.toLowerCase() !== requestId.toLowerCase() ||
    ![undefined, null, 'prepare', 'confirm', 'hoc'].includes(row.section))) {
    throw new Error(body?.error || 'Current signature evidence could not be verified. Refresh the request to retry.');
  }
  return body.signatures;
}

interface SignatureImageReaderIo {
  send(body: { requestId: string; imageSignatureId: string }, signal?: AbortSignal): Promise<Response>;
  unauthorized(): void | Promise<void>;
}

export function createSignatureImageReader(io: SignatureImageReaderIo) {
  return async (requestId: string, signatureId: string, signal?: AbortSignal): Promise<Blob> => {
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!guid.test(requestId) || !guid.test(signatureId)) throw new Error('Valid request and signature identifiers are required.');
    const response = await io.send({ requestId, imageSignatureId: signatureId }, signal);
    if (response.status === 401) await io.unauthorized();
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error || 'The signature image is unavailable.');
    }
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (type !== 'image/png' && type !== 'image/jpeg') throw new Error('The signature service did not return an image.');
    const image = await response.blob();
    if (!image.size || image.size > 5 * 1024 * 1024) throw new Error('The signature image has an invalid size.');
    return image;
  };
}

/** Authenticated read: SharePoint credentials and download URLs stay on the server. */
export const loadWorkflowSignatureImage = createSignatureImageReader({
  send: async (body, signal) => {
    const [{ acquirePortalToken }, { uploadConfig }] = await Promise.all([
      import('./portalToken.ts'), import('./uploadConfig.ts'),
    ]);
    if (!uploadConfig.isConfigured) throw new Error('The signature service is not configured.');
    const token = await acquirePortalToken();
    return fetch(`${uploadConfig.functionBaseUrl}/api/sla/signatures`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });
  },
  unauthorized: async () => { const { clearPortalToken } = await import('./portalToken.ts'); clearPortalToken(); },
});

export async function loadWorkflowRequest(requestId: string): Promise<GcpRequestEntity> {
  const [{ acquirePortalToken, clearPortalToken }, { uploadConfig }] = await Promise.all([
    import('./portalToken.ts'), import('./uploadConfig.ts'),
  ]);
  if (!uploadConfig.isConfigured) throw new Error('The workflow service is not configured. Contact your administrator.');
  const token = await acquirePortalToken();
  const response = await fetch(`${uploadConfig.functionBaseUrl}/api/sla/request`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId }), cache: 'no-store', signal: AbortSignal.timeout(60_000),
  });
  if (response.status === 401) clearPortalToken();
  const body = await response.json().catch(() => null) as { ok?: boolean; request?: GcpRequestEntity; error?: string } | null;
  if (!response.ok || !body?.ok || !body.request || body.request.gcp_requestid?.toLowerCase() !== requestId.toLowerCase() || !body.request['@odata.etag']) {
    throw new Error(body?.error || 'The current request version could not be verified. Refresh before continuing.');
  }
  return body.request;
}

/** Keep ordinary form data while taking workflow state only from the fresh authorized snapshot. */
export function overlayWorkflowRequest(parent: GcpRequestEntity, snapshot: GcpRequestEntity): GcpRequestEntity {
  if (!parent.gcp_requestid || snapshot.gcp_requestid?.toLowerCase() !== parent.gcp_requestid.toLowerCase() ||
    typeof snapshot['@odata.etag'] !== 'string' || !/^W\/"[^"\r\n]+"$/.test(snapshot['@odata.etag']) ||
    (snapshot.gcp_requeststatus !== null && parseChoiceValue(requestStatusChoices, String(snapshot.gcp_requeststatus)) === undefined) ||
    (snapshot.gcp_outcome !== null && parseChoiceValue(outcomeChoices, String(snapshot.gcp_outcome)) === undefined) ||
    (snapshot.gcp_lastupdateddate !== null && typeof snapshot.gcp_lastupdateddate !== 'string')) {
    throw new Error('The current workflow state could not be verified. Refresh the request before continuing.');
  }
  const combined = { ...parent, ...snapshot };
  // A stale formatted outcome must not resurrect a cleared authoritative value.
  if (!Object.prototype.hasOwnProperty.call(snapshot, 'gcp_outcome@OData.Community.Display.V1.FormattedValue')) {
    delete combined['gcp_outcome@OData.Community.Display.V1.FormattedValue'];
  }
  return combined;
}

export type SubmissionProgress = { parentSaved: (requestId: string) => void };
const pendingSubmissionFinalizations = new Map<string, number>();
export const hasPendingSubmissionFinalization = (requestId: string): boolean =>
  (pendingSubmissionFinalizations.get(requestId.toLowerCase()) ?? 0) > 0;

function submissionFingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(submissionFingerprint).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${submissionFingerprint(item)}`).join(',')}}`;
  return JSON.stringify(value);
}

/**
 * Once associated data is saved, an unchanged retry only repeats finalization.
 * Partial associated writes require explicit repair instead of replaying POSTs.
 */
export function createSubmissionRunner<Input extends object, Options extends object, Result extends { requestId: string }>(
  write: (input: Input, options: Options, progress: SubmissionProgress) => Promise<Result>,
  finalize: (requestId: string) => Promise<void> = finalizeRequestSubmission,
) {
  type Attempt = { fingerprint: string; requestId?: string; result?: Result; pending?: Promise<Result>; failure?: Error };
  const attempts = new Map<string, Attempt>();
  return async (input: Input, options: Options = {} as Options): Promise<Result> => {
    const fields = input as Record<string, unknown>;
    const settings = options as Record<string, unknown>;
    const scope = JSON.stringify([settings.existingRequestId ?? settings.requestId ?? null, settings.requestorContactId ?? fields.requestorEmail ?? null, fields.companyId ?? null, fields.categoryValue ?? null, fields.matterValue ?? null]);
    // Form handlers regenerate uploadedAt on each click; the persisted file
    // identity and content selection remain the same on a finalization retry.
    const stableOptions = Array.isArray(settings.documents) ? {
      ...settings,
      documents: settings.documents.map(document => {
        if (!document || typeof document !== 'object') return document;
        const { uploadedAt: _observationTime, ...identity } = document as Record<string, unknown>;
        return identity;
      }),
    } : settings;
    const fingerprint = submissionFingerprint({ input, options: stableOptions });
    let attempt = attempts.get(scope);
    if (attempt && attempt.fingerprint !== fingerprint) throw new Error(`A previous submission${attempt.requestId ? ` for request ${attempt.requestId}` : ''} needs confirmation or repair. These later form changes have not been saved. Review the saved request from Requests before continuing.`);
    if (attempt?.pending) return attempt.pending;
    if (attempt?.failure) throw attempt.failure;
    if (!attempt) { attempt = { fingerprint }; attempts.set(scope, attempt); }
    const current = attempt;
    const pending = (async () => {
      if (!current.result) {
        try {
          current.result = await write(input, options, { parentSaved: requestId => { current.requestId = requestId; } });
          current.requestId = current.result.requestId;
          const requestKey = current.requestId.toLowerCase();
          pendingSubmissionFinalizations.set(requestKey, (pendingSubmissionFinalizations.get(requestKey) ?? 0) + 1);
        } catch (failure) {
          const detail = failure instanceof Error ? failure.message : 'The associated data could not be saved.';
          current.failure = new Error(current.requestId
            ? `Request ${current.requestId} was saved, but its associated data could not all be confirmed. Open it from Requests to review or repair it before submitting again. ${detail}`
            : `The submission result could not be confirmed. Review Requests before submitting again to avoid a duplicate request. ${detail}`);
          throw current.failure;
        }
      }
      try { await finalize(current.result.requestId); }
      catch (failure) {
        const detail = failure instanceof Error ? failure.message : 'The submission could not be finalized.';
        throw new Error(`Request ${current.result.requestId} and its associated data were saved, but submission confirmation is pending. Retry this unchanged form to confirm completion; no new request will be created. ${detail}`);
      }
      attempts.delete(scope);
      const requestKey = current.result.requestId.toLowerCase();
      const count = (pendingSubmissionFinalizations.get(requestKey) ?? 1) - 1;
      if (count > 0) pendingSubmissionFinalizations.set(requestKey, count);
      else pendingSubmissionFinalizations.delete(requestKey);
      return current.result;
    })();
    current.pending = pending;
    try { return await pending; }
    finally { if (attempts.get(scope) === current) current.pending = undefined; }
  };
}
