import type { JSX, ReactNode } from 'react';
import { SharedArtifactsHostProvider } from '@canopy/ui-app/shared-artifacts';
import { useDesktopSharedArtifactsHost } from '@/hooks/useDesktopSharedArtifactsHost';

/**
 * Mounts the desktop host port for the shared Share controls, the share
 * dialog and the Shared artifacts list, in the main and Orchestrator windows.
 */
export function DesktopSharedArtifactsHostProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  // Always mounted, so a flag or sign-in change never remounts the tree.
  const host = useDesktopSharedArtifactsHost();
  return (
    <SharedArtifactsHostProvider host={host}>
      {children}
    </SharedArtifactsHostProvider>
  );
}
