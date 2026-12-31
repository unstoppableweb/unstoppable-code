import { useId, useState, type JSX } from 'react';
import type { BrowserCertificateRequest } from '@canopy/execution-engine/types/browser';
import { DialogModal, Fact, FactList } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { BrowserServerOrigin } from '@/components/browser/BrowserServerOrigin';
import { Button } from '@/components/shared/Button';
import { addToast } from '@/stores/toastStore';

// Shown after the dialog closes, so they name no computer: session replay
// records notices, and a computer's name is often its owner's.
const LIMIT_MESSAGE =
  'This preview has trusted too many certificates since the app started. Restart the app to trust another.';
const UNAVAILABLE_MESSAGE =
  'The preview closed before the certificate could be trusted.';

interface RemotePreviewCertificateDialogProps {
  request: BrowserCertificateRequest;
  /** The paired computer's name. */
  computerName: string;
}

/**
 * A paired computer's local server presented a certificate this computer
 * doesn't trust (CAN-8745). The person may trust it until the preview
 * closes; the prompting tab then reloads and the preview's other tabs
 * close. Main shows one at a time and takes the answer only from this
 * window. Its origin, the computer's name and the certificate's details
 * are masked in session replay, like the rest of the preview.
 */
export function RemotePreviewCertificateDialog({
  request,
  computerName,
}: RemotePreviewCertificateDialogProps): JSX.Element {
  const titleId = useId();
  const messageId = useId();
  const [submitting, setSubmitting] = useState(false);

  const answer = (choice: 'trust' | 'cancel'): void => {
    if (submitting) return;
    setSubmitting(true);
    void window.api.browser
      .answerCertificateRequest({
        browserId: request.browserId,
        certificateRequestId: request.id,
        answer: choice,
      })
      .then(
        ({ outcome }) => {
          if (outcome === 'limit') addToast(LIMIT_MESSAGE, 'info');
          else if (outcome === 'unavailable')
            addToast(UNAVAILABLE_MESSAGE, 'info');
        },
        () => setSubmitting(false),
      );
  };

  return (
    <DialogModal
      title={
        <BrowserServerOrigin title={request.origin} masked>
          {request.origin}
        </BrowserServerOrigin>
      }
      titleId={titleId}
      onClose={(): void => answer('cancel')}
      closeOnBackdrop={false}
      closeOnEscape={!submitting}
      showCloseButton={false}
      maxWidth="md"
      trapFocus
      dataTestId="remote-preview-certificate-dialog"
      ariaDescribedBy={messageId}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={submitting}
            onClick={(): void => answer('cancel')}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="compact"
            disabled={submitting}
            data-testid="remote-preview-certificate-trust"
            onClick={(): void => answer('trust')}
          >
            Trust for this session
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-s fg-primary">
        <p id={messageId} className="text-pretty">
          <span className={POSTHOG_REPLAY_MASK_CLASS}>{computerName}</span>
          {
            "'s server uses a certificate this computer doesn't trust. Trust it until this preview closes? This tab reloads and the preview's other tabs close."
          }
        </p>
        <FactList>
          <Fact label="Issued to" fit="break-all">
            <span className={POSTHOG_REPLAY_MASK_CLASS}>{request.subject}</span>
          </Fact>
          <Fact label="Issued by" fit="break-all">
            <span className={POSTHOG_REPLAY_MASK_CLASS}>{request.issuer}</span>
          </Fact>
          <Fact
            label="SHA-256"
            mono
            fit="break-all"
            dataTestId="remote-preview-certificate-fingerprint"
          >
            <span className={POSTHOG_REPLAY_MASK_CLASS}>
              {request.fingerprint}
            </span>
          </Fact>
        </FactList>
      </div>
    </DialogModal>
  );
}
