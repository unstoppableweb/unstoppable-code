'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import {
  SharedArtifactsHostProvider,
  type SharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import { resolveWebPdfPreviewAssets } from '@/components/remote-control/pdf-preview-assets';
import {
  copySharedArtifactText,
  createBoundWebSharedArtifactsClient,
  openSharedArtifactPage,
  sharedArtifactAbsoluteUrl,
  sharedArtifactSignInHref,
} from '@/components/share/artifacts/web-shared-artifacts-host-ports';

function ignoreLink(): void {
  // No surface under this port renders artifact content, so no link leaves.
}

/**
 * The web's view-only shared artifact port (CAN-8018). The organization
 * settings layout mounts it for the Policies card's "Allow public
 * artifacts" row and Public artifacts list, and `/chat` mounts it so the
 * Share control on a chat visual and in the file viewer renders disabled in
 * cloud chats and Remote Control: creation is desktop-only in the MVP. Each
 * route mounts it only while `canopy-shared-artifacts` is on for the
 * signed-in viewer; without it the shared controls stay hidden. Opening a
 * row opens the web viewer.
 */
export function WebSharedArtifactsHostProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const host = useMemo(
    (): SharedArtifactsHost => ({
      client: createBoundWebSharedArtifactsClient({ signedIn: true }),
      capabilities: { view: true, create: false },
      viewer: { signedIn: true, organizationIds: [] },
      // Not exercised: settings mounts no viewer. Still valid values.
      frame: { remoteAssets: false, openLink: ignoreLink },
      resolvePdfAssets: resolveWebPdfPreviewAssets,
      absoluteUrl: sharedArtifactAbsoluteUrl,
      copyText: copySharedArtifactText,
      signInHref: sharedArtifactSignInHref,
      openArtifact: openSharedArtifactPage,
    }),
    [],
  );
  return (
    <SharedArtifactsHostProvider host={host}>
      {children}
    </SharedArtifactsHostProvider>
  );
}
