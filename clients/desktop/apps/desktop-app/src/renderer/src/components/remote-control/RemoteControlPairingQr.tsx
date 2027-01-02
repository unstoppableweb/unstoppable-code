import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { Surface } from '@canopy/ui-shared/components';

const PLACEHOLDER_SRC =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export function RemoteControlPairingQr({
  qrSrc,
  expired = false,
}: {
  qrSrc: string | null;
  expired?: boolean;
}): JSX.Element {
  if (expired) {
    return (
      <div aria-hidden="true" className="h-44 w-44">
        <Surface variant="subtle" extent="parent" />
      </div>
    );
  }
  if (qrSrc === null) {
    return (
      <img
        src={PLACEHOLDER_SRC}
        alt=""
        aria-hidden="true"
        className="h-44 w-44"
        draggable={false}
      />
    );
  }
  return (
    <Surface
      variant="pairing-code"
      replay="block"
      data-testid="remote-control-pairing-qr"
    >
      <img
        src={qrSrc}
        alt={`QR code to pair a device with ${REMOTE_CONTROL_LABEL}`}
        className="h-40 w-40"
        draggable={false}
        data-testid="remote-control-pairing-qr-image"
      />
    </Surface>
  );
}
