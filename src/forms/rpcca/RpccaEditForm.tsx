import { hasPendingSubmissionFinalization } from '../../shared/workflowApi';
import { useMemo } from 'react';
import { InlineMessage } from '../../components/ui';
import { matterChoices } from '../../data/matterChoices';
import { parseDocuments } from '../../shared/documents';
import type { DocumentLink } from '../../shared/documents';
import type { SubmitResult } from '../multistep';
import RpccaForm from './RpccaForm';
import { loadRpccaFormState, submitRpccaRequest, updateRpccaRequestFromState } from './api';
import type { RpccaFormState } from './types';
import type { EditFormProps } from '../editRegistry';
import { getEditSubmissionCopy } from '../../shared/requestEditPolicy';
import { assertStillMissing } from '../repairRequest';

/**
 * Edit-mode adapter for R-PCCA (Revised Project Cost Control Analysis) requests.
 * Resolves the matter, hydrates form state from the loaded parent + child, and
 * renders RpccaForm in edit mode. The actual PATCH is delegated through
 * RpccaForm's onEditSubmit so it carries the current (possibly changed) state.
 */
const RpccaEditForm = ({
  request,
  child,
  editPurpose,
  onSaved,
  onResubmitted,
  onCancel,
}: EditFormProps) => {
  const editCopy = getEditSubmissionCopy(editPurpose);
  const matter = useMemo(
    () => matterChoices.find((m) => m.value === request.matter) ?? null,
    [request.matter]
  );

  const rpcca = child.type === 'rpcca' ? (child.records[0] ?? null) : null;

  const initialState = useMemo(
    () => loadRpccaFormState(request, rpcca ?? undefined),
    [request, rpcca]
  );

  // Existing documents stored on the parent request (gcp_documentsurl).
  const initialDocuments = useMemo(
    () => parseDocuments(request.documentsUrl),
    [request.documentsUrl]
  );

  if (!matter || !initialState || (!rpcca && editPurpose !== 'repair')) {
    return (
      <InlineMessage tone="warning" title="Can’t edit this request">
        The Revised PCCA detail record for this request couldn’t be loaded, so
        it can’t be edited right now.{' '}
        <button type="button" className="rd-back-link" onClick={onCancel}>
          Go back
        </button>
      </InlineMessage>
    );
  }

  const handleEditSubmit = async (
    state: RpccaFormState,
    documents: DocumentLink[]
  ): Promise<SubmitResult> => {
    if (editPurpose === 'repair') {
      if (!hasPendingSubmissionFinalization(request.id)) await assertStillMissing(request);
      await submitRpccaRequest(state, {
        existingRequestId: request.id,
        documents,
      });
    } else {
      if (!rpcca) throw new Error('The Revised PCCA detail record is missing.');
      await updateRpccaRequestFromState(state, {
        requestId: request.id,
        rpccaRecordId: rpcca.id,
        documents,
      });
    }
    if (editPurpose === 'resubmission') {
      await onResubmitted();
    }
    return {
      reference: request.title ?? request.id.slice(0, 8),
      toast: { message: editCopy.toastMessage, tone: 'success' },
    };
  };

  return (
    <RpccaForm
      matter={matter}
      mode="edit"
      editPurpose={editPurpose}
      initialState={initialState}
      requestId={request.id}
      initialDocuments={initialDocuments}
      onEditSubmit={handleEditSubmit}
      onEditSuccess={onSaved}
    />
  );
};

export default RpccaEditForm;
export { RpccaEditForm };
