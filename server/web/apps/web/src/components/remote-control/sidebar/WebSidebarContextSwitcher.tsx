'use client';

import { type JSX } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';
import {
  SidebarContextRow,
  resolveSidebarContextActions,
} from '@canopy/ui-app';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { useWebTeamDialogs } from '@/components/team/use-web-team-dialogs';
import type { ComputerProjectSource } from '@/components/team/browser-upgrade-port';
import { useSidebarAiCreditsBalance } from '@/components/chat/use-sidebar-ai-credits-balance';
import { useRemoteControlContextUpdates } from './use-remote-control-context-updates';
import { useWebPendingInvitations } from './use-web-pending-invitations';

export interface WebSidebarContextSwitcherProps {
  /**
   * Signed in with an account, not a guest. False shows Personal with no
   * account actions or invitations.
   */
  readonly authenticated?: boolean;
  /** The viewer's memberships; empty shows Personal alone. */
  readonly organizations: readonly WorkspaceContextOrganization[];
  /** AI Credits are on for this viewer: an OWNER or ADMIN gets the organization's AI Credits row. */
  readonly creditsVisible: boolean;
  /** Keys the pool balance read to the signed-in account. */
  readonly accountKey: string;
  /**
   * A guest's way to log in: with it, Create an organization stays in the
   * menu and says to log in first (CAN-9597).
   */
  readonly onSignIn?: () => void;
  /**
   * Fires with the new context after a switch. Selection itself lives in the
   * workspace-context provider (per tab and per account).
   */
  readonly onWorkspaceContextChange?: (context: WorkspaceContext) => void;
  /**
   * The directly controlled computer, on `/chat`: Create a team brings its
   * Personal projects (CAN-7440). Absent, the dialog shows the desktop note.
   */
  readonly computerProjects?: ComputerProjectSource | null;
}

/**
 * The web rail's top-of-sidebar context switcher (CAN-4057): the shared
 * `SidebarContextRow` with the organization actions, wired to the web's
 * router, team dialogs, AI Credits reads, and pending organization
 * invitations (CAN-3672). Mount it only when the shared
 * `sidebarContextSwitcherAvailable` holds.
 */
export function WebSidebarContextSwitcher({
  authenticated = true,
  organizations,
  creditsVisible,
  accountKey,
  onWorkspaceContextChange,
  computerProjects,
  onSignIn,
}: WebSidebarContextSwitcherProps): JSX.Element {
  const router = useRouter();
  const pathname = usePathname();
  const {
    accountId,
    workspaceContext,
    setWorkspaceContext,
    personalOrganizationId,
    organizationDigestsEnabled = false,
    personalDigestsEnabled = false,
  } = useWorkspaceContextOrganizations();
  const teamDialogs = useWebTeamDialogs({
    accountKey: accountId === null ? null : String(accountId),
    personalOrganizationId,
    computerProjects,
  });
  const contextsWithUpdates = useRemoteControlContextUpdates(
    workspaceContext,
    true,
  );
  const invitations = useWebPendingInvitations();
  // The same policy the menu renders from, so the balance read is for the
  // pool the row opens and no pool is read for anyone else.
  const { creditsOrganizationId } = resolveSidebarContextActions({
    context: workspaceContext,
    organizations,
    personalOrganizationId,
    creditsVisible,
  });
  const credits = useSidebarAiCreditsBalance(
    creditsOrganizationId === null
      ? null
      : { kind: 'organization', organizationId: creditsOrganizationId },
    accountKey,
  );
  const selectWorkspaceContext = (next: WorkspaceContext): void => {
    setWorkspaceContext(next);
    onWorkspaceContextChange?.(next);
  };

  return (
    <>
      <SidebarContextRow
        context={workspaceContext}
        organizations={organizations}
        contextsWithUpdates={contextsWithUpdates}
        invitations={invitations}
        onSelect={selectWorkspaceContext}
        placement="top"
        orgScoped={{
          authenticated,
          personalOrganizationId,
          creditsVisible,
          digestsVisible: organizationDigestsEnabled,
          personalDigestsVisible: personalDigestsEnabled,
          currentPath: pathname,
          onOpenPath: (path): void => router.push(path),
          onCreateTeam: teamDialogs.openCreateTeam,
          onInviteToTeam: teamDialogs.openInvite,
          ...(onSignIn === undefined ? {} : { onSignIn }),
          ...(creditsOrganizationId === null
            ? {}
            : {
                credits: {
                  organizationId: creditsOrganizationId,
                  balanceCredits: credits.balanceCredits,
                  refresh: credits.refresh,
                  // Only an organization's pool is read here, and the own-key
                  // compute allowance never pays for an organization's work
                  // (`readOwnKeyComputeStatus`), so only credits can: a zero
                  // pool always offers its purchase.
                  otherBillingSourceReady: false,
                },
              }),
        }}
      />
      {teamDialogs.dialog}
    </>
  );
}
