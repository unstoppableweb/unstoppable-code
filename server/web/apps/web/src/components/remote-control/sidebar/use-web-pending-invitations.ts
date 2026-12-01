'use client';

import {
  createContext,
  createElement,
  useContext,
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import type { IncomingTeamInvitation } from '@canopy/protocol/settings/organization';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import {
  ACCEPTED_FOLLOW_UP_FALLBACK_COPY,
  resolveJoinedOrganization,
  usePendingOrganizationInvitations,
  type AcceptedInvitationFollowUp,
  type PendingOrganizationInvitationsOptions,
  type SidebarContextInvitations,
} from '@canopy/ui-app';
import { useOptionalSettingsHost } from '@canopy/ui-app/settings/host';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import { lazyWebSettingsClient } from '@/lib/canopy-client/lazy-web-settings-client';

/** How long an older invitation waits for refreshed memberships. */
const MEMBERSHIP_TIMEOUT_MS = 15_000;

const PendingInvitationsContext = createContext<
  SidebarContextInvitations | undefined
>(undefined);

/** One account-scoped list above both rails, surviving their route handoff. */
export function WebPendingInvitationsProvider({
  children,
  enabled = true,
  initialSnapshot,
}: {
  readonly children: ReactNode;
  readonly enabled?: boolean;
  readonly initialSnapshot?: PendingOrganizationInvitationsOptions['initialSnapshot'];
}): ReactNode {
  const invitations = useWebPendingInvitationsState(enabled, initialSnapshot);
  return createElement(
    PendingInvitationsContext.Provider,
    { value: invitations },
    children,
  );
}

export function useWebPendingInvitations():
  | SidebarContextInvitations
  | undefined {
  return useContext(PendingInvitationsContext);
}

function projectsPath(organizationId: string): string {
  return settingsRouteToPath({
    scope: 'organization',
    organizationId,
    page: 'projects',
  });
}

/**
 * The web switcher's pending organization invitations (CAN-3672), on both
 * the Portal and cloud rails. The protected layout's membership snapshot is
 * the account-refresh signal: each router refresh hands the provider a new
 * snapshot, even when its contents did not change.
 */
function useWebPendingInvitationsState(
  enabled: boolean,
  initialSnapshot: PendingOrganizationInvitationsOptions['initialSnapshot'],
): SidebarContextInvitations {
  const router = useRouter();
  const settingsHost = useOptionalSettingsHost();
  const {
    accountId,
    organizations,
    selectOrganizationWhenListed,
    subscribeToContextChoice,
  } = useWorkspaceContextOrganizations();
  const accountKey = !enabled || accountId === null ? null : String(accountId);

  const memberships = useRef(organizations);
  const membershipListeners = useRef(new Set<() => void>());
  useEffect(() => {
    memberships.current = organizations;
    for (const listener of membershipListeners.current) listener();
  }, [organizations]);

  /** The joined membership once refreshed data lists it, else `null`. */
  const waitForJoinedMembership = useCallback(
    (
      invitation: IncomingTeamInvitation,
      before: readonly WorkspaceContextOrganization[],
      signal: AbortSignal,
    ): Promise<WorkspaceContextOrganization | null> =>
      new Promise((resolve) => {
        const listeners = membershipListeners.current;
        let settled = false;
        const finish = (value: WorkspaceContextOrganization | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          listeners.delete(check);
          signal.removeEventListener('abort', abort);
          resolve(value);
        };
        const abort = (): void => finish(null);
        function check(): void {
          const joined = resolveJoinedOrganization({
            invite: invitation,
            before,
            after: memberships.current,
          });
          if (joined !== null) finish(joined);
        }
        const timeoutId = setTimeout(abort, MEMBERSHIP_TIMEOUT_MS);
        signal.addEventListener('abort', abort);
        listeners.add(check);
        if (signal.aborted) abort();
        else check();
      }),
    [],
  );

  const onAccepted = useCallback(
    async ({
      invitation,
      before,
      signal,
    }: AcceptedInvitationFollowUp): Promise<string | null> => {
      // The id is known: register the selection, open Projects, then refresh
      // so the destination's layout lists the membership the selection waits
      // for, as other membership follow-ups do.
      const organizationId = invitation.organizationId;
      if (organizationId !== undefined) {
        const selected = new Promise<boolean>((resolve) => {
          selectOrganizationWhenListed(organizationId, resolve, signal);
        });
        if (signal.aborted) return null;
        router.push(projectsPath(organizationId));
        router.refresh();
        const landed = await selected;
        return signal.aborted || landed
          ? null
          : ACCEPTED_FOLLOW_UP_FALLBACK_COPY;
      }
      // An older server names the organization only: refresh first and
      // pick the one same-named membership the refresh added.
      router.refresh();
      const joined = await waitForJoinedMembership(invitation, before, signal);
      if (signal.aborted) return null;
      if (joined === null) return ACCEPTED_FOLLOW_UP_FALLBACK_COPY;
      const selected = new Promise<boolean>((resolve) => {
        selectOrganizationWhenListed(joined.id, resolve, signal);
      });
      router.push(projectsPath(joined.id));
      router.refresh();
      const landed = await selected;
      return signal.aborted || landed ? null : ACCEPTED_FOLLOW_UP_FALLBACK_COPY;
    },
    [router, selectOrganizationWhenListed, waitForJoinedMembership],
  );

  const readMemberships = useCallback(
    (): readonly WorkspaceContextOrganization[] => memberships.current,
    [],
  );
  const onReview = useCallback((): void => {
    router.push(settingsRouteToPath({ scope: 'organizations' }));
  }, [router]);

  const invitations = usePendingOrganizationInvitations({
    client: settingsHost?.client ?? lazyWebSettingsClient,
    accountKey,
    initialSnapshot,
    refreshSignal: organizations,
    readMemberships,
    onAccepted,
    onReview,
    reconcileAccount: async (): Promise<void> => {
      router.refresh();
    },
  });
  const cancelFollowUp = invitations.cancelFollowUp;
  useEffect(() => {
    if (cancelFollowUp === undefined) return undefined;
    return subscribeToContextChoice?.(cancelFollowUp);
  }, [cancelFollowUp, subscribeToContextChoice]);
  return invitations;
}
