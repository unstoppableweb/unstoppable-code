import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { REMOTE_CONTROL_PAIRING_PATH } from '@canopy/protocol/remote-control/pairing-link';
import { RemoteControlPairingHandoff } from '@/components/remote-control/remote-control-pairing-handoff';
import { readViewerSession } from '@/lib/account/viewer-session';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { resolveRemoteControlPairingDestination } from '@/lib/remote-control/pairing-handoff-destination';
import { getRequestOrigin } from '@/lib/request-origin';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return {
    ...buildBrandMetadata({
      brand,
      origin,
      title: REMOTE_CONTROL_LABEL,
      description: `Connect this device to ${REMOTE_CONTROL_LABEL}.`,
      url: new URL(REMOTE_CONTROL_PAIRING_PATH, origin),
      index: false,
      follow: false,
    }),
    // The pairing link rides in the fragment, which browsers never put in a
    // Referer; this keeps even the page URL out of outbound requests.
    referrer: 'no-referrer',
  };
}

/**
 * `/portal/pair` — the page a desktop's Remote Control QR code opens
 * (CAN-2938).
 *
 * Deliberately outside the `(protected)` group and anonymously reachable
 * (`PUBLIC_EXACT_PATHS`): a protected route would bounce a signed-out phone
 * to `/login` server-side before any script could move the code out of the
 * fragment, and the fragment does not survive sign-in. The server only picks
 * where to go next; it never sees the link. It accepts the direct
 * `#device=&secret=` link (CAN-5985); Portal's legacy `#code=` is retired
 * (CAN-5986).
 */
export default async function RemoteControlPairingPage(): Promise<JSX.Element> {
  let viewer: { isAnonymous: boolean; id: string } | null = null;
  try {
    const session = await readViewerSession(await headers());
    viewer = session
      ? { isAnonymous: session.user.isAnonymous === true, id: session.user.id }
      : null;
  } catch {
    // Fail toward sign-in: `/login` with a callback is safe for any viewer,
    // and the protected layout re-checks the session on arrival.
    viewer = null;
  }
  return (
    <Surface
      as="main"
      variant="app-pane"
      padding="roomy"
      extent="window"
      className="flex items-center justify-center"
    >
      <RemoteControlPairingHandoff
        destination={resolveRemoteControlPairingDestination(viewer)}
        viewerAccountId={viewer && !viewer.isAnonymous ? viewer.id : null}
      />
    </Surface>
  );
}
