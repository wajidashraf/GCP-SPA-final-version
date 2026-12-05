import { useMemo } from 'react';
import { InlineMessage } from '../../components/ui';
import { matterChoices } from '../../data/matterChoices';
import { parseDocuments } from '../../shared/documents';
import type { DocumentLink } from '../../shared/documents';
import type { SubmitResult } from '../multistep';
import { createSubmissionRunner, hasPendingSubmissionFinalization, type SubmissionProgress } from '../../shared/workflowApi';
import type { UpdatePblIds } from './api';
import PblForm from './PblForm';
import {
  loadPblFormState,
  submitPblRequest,
  updatePblRequestFromState,
} from './api';
import type { PblFormState } from './types';
import type { EditFormProps } from '../editRegistry';
import { getEditSubmissionCopy } from '../../shared/requestEditPolicy';
import {
  assertStillMissing,
  selectPblRepairPath,
} from '../repairRequest';

const repairPblBidders = createSubmissionRunner(async (
  state: PblFormState,
  ids: UpdatePblIds,
  progress: SubmissionProgress,
) => {
  progress.parentSaved(ids.requestId);
  await updatePblRequestFromState(state, ids);
  return { requestId: ids.requestId };
});

/**
 * Edit-mode adapter for PBL requests. Resolves the matter, hydrates form state
 * from the loaded parent + PBL child + bidder rows, and renders PblForm in
 * edit mode. The actual PATCH/diff is delegated through PblForm's onEditSubmit
 * so it carries the current (possibly changed) form state; the loaded bidder
 * rows are kept here as the diff baseline.
 */
const PblEditForm = ({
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

  const pblChild = child.type === 'pbl' ? child : null;
  const pbl = pblChild?.records[0] ?? null;

  // useRequestDetail loads bidders across the request's PBL records; scope the
  // baseline to the record actually being edited.
  const bidders = useMemo(
    () =>
      pblChild && pbl
        ? pblChild.bidders.filter((b) => b.pblRequestId === pbl.id)
        : [],
    [pblChild, pbl]
  );

  const initialState = useMemo(
    () =>
      pbl || editPurpose === 'repair'
        ? loadPblFormState(request, pbl ?? undefined, bidders)
        : null,
    [request, pbl, bidders, editPurpose]
  );

  // Existing documents stored on the parent request (gcp_documentsurl).
  const initialDocuments = useMemo(
    () => parseDocuments(request.documentsUrl),
    [request.documentsUrl]
  );

  if (!matter || (!pbl && editPurpose !== 'repair') || !initialState) {
    return (
      <InlineMessage tone="warning" title="Can’t edit this request">
        The PBL detail record for this request couldn’t be loaded, so it can’t
        be edited right now.{' '}
        <button type="button" className="rd-back-link" onClick={onCancel}>
          Go back
        </button>
      </InlineMessage>
    );
  }

  const handleEditSubmit = async (
    state: PblFormState,
    documents: DocumentLink[]
  ): Promise<SubmitResult> => {
    if (editPurpose === 'repair') {
      if (!hasPendingSubmissionFinalization(request.id)) await assertStillMissing(request);
      const repairPath = selectPblRepairPath({
        childCount: pbl ? 1 : 0,
        bidderCount: bidders.length,
      });

      if (repairPath === 'create-child') {
        await submitPblRequest(state, {
          existingRequestId: request.id,
          documents,
        });
      } else if (repairPath === 'add-bidders' && pbl) {
        await repairPblBidders(state, {
          requestId: request.id,
          pblRecordId: pbl.id,
          originalBidders: bidders,
          documents,
        });
      } else {
        throw new Error(
          'The PBL associated records already exist. Reload this request before continuing.',
        );
      }
    } else {
      if (!pbl) {
        throw new Error('The PBL detail record could not be loaded.');
      }
      await updatePblRequestFromState(state, {
        requestId: request.id,
        pblRecordId: pbl.id,
        originalBidders: bidders,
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
    <PblForm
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

export default PblEditForm;
export { PblEditForm };
