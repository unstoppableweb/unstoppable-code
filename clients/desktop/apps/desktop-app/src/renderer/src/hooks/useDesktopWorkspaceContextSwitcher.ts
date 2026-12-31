import { sidebarFailureMeta } from '@/lib/sidebar-failure-toast';
import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  contextKeysWithUpdates,
  sidebarContextSwitcherAvailable,
} from '@canopy/ui-app';
import type {
  CanopyCloudAccountPublicState,
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/desktop-shared/types';
import { useForeignActivityProjection } from '@/hooks/useForeignActivityProjection';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { isGuestAccount } from '@/hooks/useIsGuestCredential';
import { useGitHubStore } from '@/stores/githubStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export interface DesktopWorkspaceContextSwitcher {
  readonly available: boolean;
  readonly account: CanopyCloudAccountPublicState | null;
  readonly authenticated: boolean;
  readonly context: WorkspaceContext;
  readonly organizations: readonly WorkspaceContextOrganization[];
  readonly currentOrganization: WorkspaceContextOrganization | null;
  readonly switching: boolean;
  readonly contextsWithUpdates: ReadonlySet<string>;
  readonly select: (context: WorkspaceContext) => void;
}

export interface DesktopWorkspaceContextAvailability {
  readonly account: CanopyCloudAccountPublicState | null;
  readonly orgProjectsEnabled: boolean;
  readonly authenticated: boolean;
  readonly available: boolean;
}

export function useDesktopWorkspaceContextAvailability(): DesktopWorkspaceContextAvailability {
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const { account } = useCanopyCloudAccountState();
  const authenticated = account?.account != null && !isGuestAccount(account);
  return {
    account,
    orgProjectsEnabled,
    authenticated,
    available: sidebarContextSwitcherAvailable({ orgProjectsEnabled }),
  };
}

export function useDesktopWorkspaceContextSwitcher({
  account,
  orgProjectsEnabled,
  authenticated,
  available,
}: DesktopWorkspaceContextAvailability): DesktopWorkspaceContextSwitcher {
  const addToast = useGitHubStore((state) => state.addToast);
  const foreignActivity = useForeignActivityProjection(orgProjectsEnabled);
  const workspaceContext = useWorkspaceContextStore(
    useShallow((store) => ({
      context: store.state.context,
      organizations: store.state.organizations,
    })),
  );
  const setWorkspaceContext = useWorkspaceContextStore(
    (state) => state.setContext,
  );
  const [switching, setSwitching] = useState(false);
  const contextsWithUpdates = useMemo(
    () => contextKeysWithUpdates(foreignActivity),
    [foreignActivity],
  );
  const { context, organizations } = workspaceContext;
  const select = (next: WorkspaceContext): void => {
    setSwitching(true);
    void setWorkspaceContext(next)
      .catch((error: unknown) => {
        addToast(
          "You're still where you were.",
          'error',
          undefined,
          sidebarFailureMeta({
            title: "Couldn't switch context",
            caught: error,
            retry: () => select(next),
          }),
        );
      })
      .finally(() => setSwitching(false));
  };
  return {
    available,
    account,
    authenticated,
    context,
    organizations,
    currentOrganization:
      context.kind === 'organization'
        ? (organizations.find(
            (organization) => organization.id === context.organizationId,
          ) ?? null)
        : null,
    switching,
    contextsWithUpdates,
    select,
  };
}
