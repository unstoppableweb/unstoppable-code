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

function ignoreLink(): void {}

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
      frame: { network: 'none', openLink: ignoreLink },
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
