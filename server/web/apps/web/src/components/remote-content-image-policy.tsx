'use client';

import { type JSX, type ReactNode, useSyncExternalStore } from 'react';
import {
  MarkdownImageSourcePolicyProvider,
  isRemoteContentImageSource,
} from '@canopy/ui-shared/components/Markdown';
import { isAllowedArtifactImage } from '@/lib/canopy-client/chat-visual-links';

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
