import type { JSX } from 'react';
import type { RemoteIncomingPairing } from '@canopy/desktop-shared/types';
import { DialogModal } from '@/components/shared/DialogModal';
import {
  IncomingPairingRequestActions,
  IncomingPairingRequestBody,
  IncomingPairingTitle,
} from './IncomingPairingRequest';
import { useIncomingPairingResponse } from './incoming-pairing-response';

export interface IncomingPairingPromptProps {
  readonly request: RemoteIncomingPairing;
}

export function IncomingPairingPrompt({
  request,
}: IncomingPairingPromptProps): JSX.Element {
  const { busy, error, respond } = useIncomingPairingResponse(
    request.pairingId,
  );
  return (
    <DialogModal
      onClose={() => respond(false)}
      closeOnBackdrop={false}
      closeOnEscape={busy === null}
      closeButtonDisabled={busy !== null}
      title={<IncomingPairingTitle request={request} />}
      maxWidth="md"
      trapFocus
      dataTestId="remote-access-incoming-pairing"
      footer={<IncomingPairingRequestActions busy={busy} onRespond={respond} />}
    >
      <IncomingPairingRequestBody request={request} error={error} />
    </DialogModal>
  );
}
