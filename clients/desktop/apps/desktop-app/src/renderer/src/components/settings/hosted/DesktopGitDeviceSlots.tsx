import { useLayoutEffect, type JSX, type ReactNode } from 'react';
import { create } from 'zustand';
import {
  GitSettingsSlotsProvider,
  type GitSettingsSlots,
} from '@canopy/ui-app/settings/github';
import { GitHubDeviceSection } from '../GitHubDeviceSection';

interface GitHubRowsPlacementState {
  readonly holders: number;
}

const useGitHubRowsPlacementStore = create<GitHubRowsPlacementState>(() => ({
  holders: 0,
}));

// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the section it places
export function useGitHubRowsInHostedPage(): boolean {
  return useGitHubRowsPlacementStore((state) => state.holders > 0);
}

function HostedGitHubDeviceSection(): JSX.Element {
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
