import { useEffect, useState } from 'react';
import { ImageOff, Loader2 } from 'lucide-react';
import { loadWorkflowSignatureImage } from '../../shared/workflowApi';

type SignatureImageProps = {
  src: string;
  alt: string;
  className: string;
  requestId: string;
  signatureId: string;
};

const SignatureImage = ({ src, alt, className, requestId, signatureId }: SignatureImageProps) => {
  const key = `${requestId}:${signatureId}:${src}`;
  const [image, setImage] = useState<{ key: string; url?: string; failed?: boolean }>({ key });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let objectUrl: string | undefined;
    setImage({ key });
    void loadWorkflowSignatureImage(requestId, signatureId, controller.signal).then(blob => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setImage({ key, url: objectUrl });
    }).catch(() => { if (active) setImage({ key, failed: true }); });
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key, requestId, signatureId]);
  const current = image.key === key ? image : { key };

  if (current.failed) {
    return (
      <span className="sig-image-error" role="img" aria-label={`${alt} could not be displayed`}>
        <ImageOff size={18} aria-hidden="true" />
        <span>Signature image unavailable</span>
        <a href={src} target="_blank" rel="noreferrer">
          Open file
        </a>
      </span>
    );
  }

  if (!current.url) return <span role="status" aria-label="Loading signature image"><Loader2 size={18} className="sig-spin" aria-hidden="true" /></span>;

  return (
    <img
      src={current.url}
      alt={alt}
      className={className}
      loading="lazy"
      onError={() => setImage({ key, failed: true })}
    />
  );
};

export { SignatureImage };
