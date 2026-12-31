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
    referrer: 'no-referrer',
  };
}

export default async function RemoteControlPairingPage(): Promise<JSX.Element> {
  let viewer: { isAnonymous: boolean; id: string } | null = null;
  try {
    const session = await readViewerSession(await headers());
    viewer = session
      ? { isAnonymous: session.user.isAnonymous === true, id: session.user.id }
      : null;
  } catch {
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
