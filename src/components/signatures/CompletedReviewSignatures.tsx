import { useEffect, useState } from 'react';
import { PenLine } from 'lucide-react';
import { InlineMessage, LoadingState } from '../ui';
import { getReviewSignatures } from '../../shared/reviewSignatureHistory';
import { listSignaturesForRequest } from '../../shared/services/signatureService';
import type { GcpSignature } from '../../shared/services/signatureService';
import { SignatureImage } from './SignatureImage';

const signedAtFormat = new Intl.DateTimeFormat('en-MY', {
  dateStyle: 'medium',
  timeStyle: 'long',
  timeZone: 'Asia/Kuala_Lumpur',
});

const SavedSignatureGroup = ({
  title,
  requestId,
  signatures,
}: {
  title: string;
  requestId: string;
  signatures: readonly GcpSignature[];
}) => (
  <div className="sig-group">
    <h3 className="sig-group-title">{title}</h3>
    {signatures.length === 0 ? (
      <p className="sig-empty">Not recorded</p>
    ) : (
      <div className="sig-grid">
        {signatures.map((signature) => {
          const name = signature.signatoryName?.trim();
          const signedAt = Date.parse(signature.createdOn ?? '');
          return (
            <div key={signature.id} className="sig-box sig-box--signed">
              {signature.signUrl ? (
                <div className="sig-img-wrapper">
                  <SignatureImage
                    requestId={requestId}
                    signatureId={signature.id}
                    src={signature.signUrl}
                    alt={name ? `Signature of ${name}` : 'Saved signature'}
                    className="sig-img"
                  />
                </div>
              ) : null}
              <div className="sig-info">
                <strong className="sig-name">{name || 'Not recorded'}</strong>
                {Number.isFinite(signedAt) ? (
                  <time className="sig-date" dateTime={new Date(signedAt).toISOString()}>
                    Signed: {signedAtFormat.format(signedAt)}
                  </time>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    )}
  </div>
);

export function CompletedReviewSignatures({ requestId }: { requestId: string }) {
  const [signatures, setSignatures] = useState<GcpSignature[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void listSignaturesForRequest(requestId)
      .then((saved) => { if (!cancelled) setSignatures(saved); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [requestId]);

  const groups = signatures && getReviewSignatures(requestId, signatures);

  return (
    <section className="sig-section">
      <div className="sig-section-header">
        <h2 className="sig-section-title">
          <PenLine size={18} aria-hidden="true" />
          Signatures
        </h2>
      </div>
      {failed ? (
        <InlineMessage tone="error">Could not load saved signatures. Refresh to try again.</InlineMessage>
      ) : groups ? (
        <>
          <SavedSignatureGroup title="Prepared and Compiled By" requestId={requestId} signatures={groups.prepare} />
          <SavedSignatureGroup title="Checked and Confirmed By" requestId={requestId} signatures={groups.confirm} />
          {groups.unknown.length > 0 ? (
            <SavedSignatureGroup title="Step not recorded" requestId={requestId} signatures={groups.unknown} />
          ) : null}
        </>
      ) : (
        <LoadingState message="Loading signatures…" size="sm" />
      )}
    </section>
  );
}
