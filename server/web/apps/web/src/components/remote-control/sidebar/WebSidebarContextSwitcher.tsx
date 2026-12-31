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
  readonly authenticated?: boolean;
  readonly organizations: readonly WorkspaceContextOrganization[];
  readonly creditsVisible: boolean;
  readonly accountKey: string;
  readonly onSignIn?: () => void;
  readonly onWorkspaceContextChange?: (context: WorkspaceContext) => void;
  readonly computerProjects?: ComputerProjectSource | null;
}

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
                  otherBillingSourceReady: false,
                },
              }),
        }}
      />
      {teamDialogs.dialog}
    </>
  );
}
