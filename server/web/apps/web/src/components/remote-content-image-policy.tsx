'use client';

import { type JSX, type ReactNode, useSyncExternalStore } from 'react';
import {
  MarkdownImageSourcePolicyProvider,
  isRemoteContentImageSource,
} from '@canopy/ui-shared/components/Markdown';
import { isAllowedArtifactImage } from '@/lib/canopy-client/chat-visual-links';

/**
 * Markdown on web was written by another computer or an agent (CAN-9440), so
 * its images load only from `https:` on a host outside this page's, the API's
 * and every brand's site, as a shared artifact's do: a request never carries
 * the viewer's cookies.
 */
function allowsRemoteContentImage(src: string): boolean {
  return (
    isRemoteContentImageSource(src) &&
    isAllowedArtifactImage(src.trim(), window.location.href)
  );
}

const refusesEveryImage = (): boolean => false;
const noSubscription = (): (() => void) => () => undefined;

export function RemoteContentImagePolicy({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  // Nothing loads on the server, nor in the render that hydrates its HTML,
  // so the two agree; images load once the page has hydrated.
  const hydrated = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  return (
    <MarkdownImageSourcePolicyProvider
      value={hydrated ? allowsRemoteContentImage : refusesEveryImage}
    >
      {children}
    </MarkdownImageSourcePolicyProvider>
  );
}
