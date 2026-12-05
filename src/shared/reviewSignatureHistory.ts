import type { GcpSignature } from './services/signatureService';

export const hasCompletedSignatureReview = (
  stage: number | null,
  decisionCode: number | null,
): boolean => {
  // Direct acknowledgement can reach these stages without going through review.
  if (stage === 9 || stage === 10) return decisionCode === 1;
  return stage === 6 || stage === 7 || stage === 8 || stage === 11 || stage === 12;
};

export const getReviewSignatures = (
  requestId: string,
  signatures: readonly GcpSignature[],
) => {
  const groups = {
    prepare: [] as GcpSignature[],
    confirm: [] as GcpSignature[],
    unknown: [] as GcpSignature[],
  };
  for (const signature of signatures) {
    if (signature.requestId?.toLowerCase() !== requestId.toLowerCase()) continue;
    if (signature.section === 'prepare' || signature.section === 'confirm') {
      groups[signature.section].push(signature);
    } else if (signature.section === undefined && signature.signatoryEmail?.trim().toLowerCase() !== 'hoc') {
      groups.unknown.push(signature);
    }
  }
  return groups;
};
