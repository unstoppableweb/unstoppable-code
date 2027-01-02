import type { JSX, ReactNode } from 'react';
import { SharedArtifactsHostProvider } from '@canopy/ui-app/shared-artifacts';
import { useDesktopSharedArtifactsHost } from '@/hooks/useDesktopSharedArtifactsHost';

export function DesktopSharedArtifactsHostProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const host = useDesktopSharedArtifactsHost();
  return (
    <SharedArtifactsHostProvider host={host}>
      {children}
    </SharedArtifactsHostProvider>
  );
}
