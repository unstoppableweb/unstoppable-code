import type { JSX, ReactNode } from 'react';
import { SharedArtifactsHostProvider } from '@canopy/ui-app/shared-artifacts';
import { useDesktopSharedArtifactsHost } from '@/hooks/useDesktopSharedArtifactsHost';

/**
 * Mounts the desktop host port for the shared Share controls, the share
 * dialog and the Shared artifacts list. A window that can't confirm a share
 * (the App Advisor window) passes `enabled={false}` and offers none.
 */
export function DesktopSharedArtifactsHostProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return enabled ? <HostProvider>{children}</HostProvider> : <>{children}</>;
}

function HostProvider({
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
