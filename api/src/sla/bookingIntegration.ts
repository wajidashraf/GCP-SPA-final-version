import { createHash } from 'node:crypto';
import type { ChangeSetOperation } from '../dataverse/dataverseBatch.js';
import { BookingError, type BookingTransactionContext } from '../dataverse/engagementBooking.js';
import { currentPortalBaseUrl } from '../dataverse/dataverseEnv.js';
import { isSlaEnabledForPortal } from './portalScope.js';
import { createWorkflowIo } from './workflowIo.js';
import { prepareWorkflowChange, type WorkflowIo } from './workflowService.js';
import { prepareLifecycleNotifications } from './lifecycleNotifications.js';

interface Dependencies {
  portal(): string | undefined;
  enabled(portal: string): boolean;
  io(slotId: string | null): WorkflowIo;
}
const defaults: Dependencies = {
  portal: currentPortalBaseUrl, enabled: isSlaEnabledForPortal,
  io: selectedSlotId => createWorkflowIo({ selectedSlotId }),
};

/** SLA evidence is part of the existing guarded booking transaction. No second
 * parent write and no schema read for a site that has not been activated. */
export async function prepareBookingSlaTransaction(operations: readonly ChangeSetOperation[], context: BookingTransactionContext, dependencies: Dependencies = defaults): Promise<readonly ChangeSetOperation[]> {
  const portal = dependencies.portal();
  if (!portal || !dependencies.enabled(portal)) return operations;
  const requestId = String(context.request.gcp_requestid).toLowerCase();
  const io = dependencies.io(context.selectedSlotId);
  const request = await io.readRequest(requestId);
  const guard = operations.find(operation => operation.path === `gcp_requests(${requestId})`);
  if (!guard || guard.headers?.['If-Match'] !== request.etag || context.request['@odata.etag'] !== request.etag) {
    throw new BookingError('The request changed before its booking SLA could be saved. Refresh before retrying.', 409);
  }
  const action = context.action === 'create' ? 'booking_created' : context.action === 'cancel' ? 'booking_cancelled' : 'booking_rescheduled';
  const operationId = context.operationId ?? createHash('sha256').update(JSON.stringify([
    'booking-sla-v1', context.identity, context.action, context.engagementId, context.selectedSlotId,
    request.etag, operations.map(operation => ({ path: operation.path, body: operation.body })),
  ])).digest('hex');
  const input = { operationId };
  const change = await prepareWorkflowChange(request, action, input, context.identity, io);
  if (!change.document || change.duplicate) return operations;
  const document = await prepareLifecycleNotifications(change.document, { ...request.row, ...guard.body, ...change.parentBody }, key => io.resolveContacts(key, request, input));
  return operations.map(operation => operation === guard ? {
    ...operation, body: { ...operation.body, ...change.parentBody, gcp_slatrackingjson: JSON.stringify(document) },
  } : operation);
}
