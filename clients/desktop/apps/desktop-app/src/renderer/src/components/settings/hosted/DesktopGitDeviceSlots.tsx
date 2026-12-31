import { useLayoutEffect, type JSX, type ReactNode } from 'react';
import { create } from 'zustand';
import {
  GitSettingsSlotsProvider,
  type GitSettingsSlots,
} from '@canopy/ui-app/settings/github';
import { GitHubDeviceSection } from '../GitHubDeviceSection';

/**
 * This computer's GitHub section on the hosted Git page: GitHub on this
 * computer leads the page, above GitHub in the cloud. While the shared page
 * is not showing (signed out, loading, failed, or the server's Git page
 * off), the page's "On this computer" region shows the same section;
 * {@link useGitHubRowsInHostedPage} tells it which.
 */

interface GitHubRowsPlacementState {
  /** How many mounted shared pages hold this computer's GitHub section. */
  readonly holders: number;
}

const useGitHubRowsPlacementStore = create<GitHubRowsPlacementState>(() => ({
  holders: 0,
}));

/**
 * True while the shared Git page shows this computer's GitHub section, so
 * the "On this computer" region does not show it a second time.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the section it places
export function useGitHubRowsInHostedPage(): boolean {
  return useGitHubRowsPlacementStore((state) => state.holders > 0);
}

function HostedGitHubDeviceSection(): JSX.Element {
  // Before paint, so the region's own copy never shows beside this one.
  useLayoutEffect(() => {
    const change = (delta: 1 | -1): void =>
      useGitHubRowsPlacementStore.setState((state) => ({
        holders: state.holders + delta,
      }));
    change(1);
    return (): void => change(-1);
  }, []);
  return <GitHubDeviceSection />;
}

const DESKTOP_GIT_SLOTS: GitSettingsSlots = {
  GitHubDeviceSection: HostedGitHubDeviceSection,
};

/**
 * Supplies this computer's GitHub section to the hosted Git page. Mounted
 * around the hosted account pages in the hosted content chunk.
 */
export function DesktopGitDeviceSlotsProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <GitSettingsSlotsProvider slots={DESKTOP_GIT_SLOTS}>
      {children}
    </GitSettingsSlotsProvider>
  );
}
