import { useLayoutEffect, type JSX, type ReactNode } from 'react';
import { create } from 'zustand';
import {
  IntegrationsSettingsSlotsProvider,
  type GitHubConnectionFrameProps,
  type IntegrationsSettingsSlots,
} from '@canopy/ui-app/settings/github';
import { ProviderAuthPanel } from '@/components/auth/ProviderAuthPanel';

/**
 * This computer's GitHub rows on the hosted Connections page: the GitHub
 * sign-in leads the shared GitHub card and its sign-in method (and token)
 * follow the card's account rows. While the shared page is not showing
 * (signed out, loading, failed, or the server's Connections page off), the
 * page's "On this computer" region shows them as a card of their own;
 * {@link useGitHubRowsInHostedPage} tells it which.
 */

interface GitHubRowsPlacementState {
  /** How many mounted shared pages hold this computer's GitHub rows. */
  readonly holders: number;
}

const useGitHubRowsPlacementStore = create<GitHubRowsPlacementState>(() => ({
  holders: 0,
}));

/**
 * True while the shared Connections page shows this computer's GitHub rows,
 * so the "On this computer" region does not show them a second time.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the rows it places
export function useGitHubRowsInHostedPage(): boolean {
  return useGitHubRowsPlacementStore((state) => state.holders > 0);
}

function DesktopGitHubConnectionFrame({
  children,
}: GitHubConnectionFrameProps): JSX.Element {
  // Before paint, so the region's own copy never shows beside this one.
  useLayoutEffect(() => {
    const change = (delta: 1 | -1): void =>
      useGitHubRowsPlacementStore.setState((state) => ({
        holders: state.holders + delta,
      }));
    change(1);
    return (): void => change(-1);
  }, []);
  return (
    <ProviderAuthPanel provider="github" layout="card">
      {children}
    </ProviderAuthPanel>
  );
}

const DESKTOP_INTEGRATIONS_SLOTS: IntegrationsSettingsSlots = {
  GitHubConnectionFrame: DesktopGitHubConnectionFrame,
};

/**
 * Supplies this computer's GitHub rows to the hosted Connections page.
 * Mounted around the hosted account pages in the hosted content chunk.
 */
export function DesktopIntegrationsDeviceSlotsProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <IntegrationsSettingsSlotsProvider slots={DESKTOP_INTEGRATIONS_SLOTS}>
      {children}
    </IntegrationsSettingsSlotsProvider>
  );
}
