import { hasPendingSubmissionFinalization } from '../../shared/workflowApi';
import { useMemo } from 'react';
import { InlineMessage } from '../../components/ui';
import { matterChoices } from '../../data/matterChoices';
import { parseDocuments } from '../../shared/documents';
import type { DocumentLink } from '../../shared/documents';
import type { SubmitResult } from '../multistep';
import RppForm from './RppForm';
import { loadRppFormState, submitRppRequest, updateRppRequestFromState } from './api';
import type { RppFormState } from './types';
import type { EditFormProps } from '../editRegistry';
import { getEditSubmissionCopy } from '../../shared/requestEditPolicy';
import { assertStillMissing } from '../repairRequest';

/**
 * Edit-mode adapter for R-PP (Revised Procurement Plan) requests. Resolves the
 * matter, hydrates form state from the loaded parent + child, and renders RppForm
 * in edit mode. The actual PATCH is delegated through RppForm's onEditSubmit so
 * it carries the current (possibly changed) form state.
 */
const RppEditForm = ({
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

  const rpp = child.type === 'rpp' ? (child.records[0] ?? null) : null;

  const initialState = useMemo(
    () => loadRppFormState(request, rpp ?? undefined),
    [request, rpp]
  );

  // Existing documents stored on the parent request (gcp_documentsurl).
  const initialDocuments = useMemo(
    () => parseDocuments(request.documentsUrl),
    [request.documentsUrl]
  );

  if (!matter || !initialState || (!rpp && editPurpose !== 'repair')) {
    return (
      <InlineMessage tone="warning" title="Can’t edit this request">
        The Revised PP detail record for this request couldn’t be loaded, so it
        can’t be edited right now.{' '}
        <button type="button" className="rd-back-link" onClick={onCancel}>
          Go back
        </button>
      </InlineMessage>
    );
  }

  const handleEditSubmit = async (
    state: RppFormState,
    documents: DocumentLink[]
  ): Promise<SubmitResult> => {
    if (editPurpose === 'repair') {
      if (!hasPendingSubmissionFinalization(request.id)) await assertStillMissing(request);
      await submitRppRequest(state, {
        existingRequestId: request.id,
        documents,
      });
    } else {
      if (!rpp) throw new Error('The Revised PP detail record is missing.');
      await updateRppRequestFromState(state, {
        requestId: request.id,
        rppRecordId: rpp.id,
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
    <RppForm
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

export default RppEditForm;
export { RppEditForm };
