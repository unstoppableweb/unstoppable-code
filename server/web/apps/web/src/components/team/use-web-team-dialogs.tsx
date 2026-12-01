'use client';

import { useState, type JSX } from 'react';
import dynamic from 'next/dynamic';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import type { ComputerProjectSource } from './browser-upgrade-port';

// Opened from the account menu, never part of the first screen: the shared
// dialog and its upgrade store load only when one opens.
const PersonalTeamUpgradeDialog = dynamic(
  () =>
    import('./personal-team-upgrade-dialog').then(
      (module) => module.PersonalTeamUpgradeDialog,
    ),
  { ssr: false },
);
const TeamInviteDialog = dynamic(
  () =>
    import('./personal-team-upgrade-dialog').then(
      (module) => module.TeamInviteDialog,
    ),
  { ssr: false },
);

type TeamDialog =
  | { readonly kind: 'create'; readonly personalOrganizationId: string }
  | {
      readonly kind: 'invite';
      readonly organization: WorkspaceContextOrganization;
    };

/**
 * The account menu's Invite your team dialogs on the web (CAN-3706): Create a
 * team from Personal, or invite into an organization. Both are the shared
 * dialog and outlive the closed menu.
 */
export function useWebTeamDialogs({
  accountKey,
  personalOrganizationId,
  computerProjects,
}: {
  /** The signed-in, non-guest account, or `null`. */
  readonly accountKey: string | null;
  readonly personalOrganizationId: string | null;
  /** Create a team brings this computer's Personal projects (CAN-7440). */
  readonly computerProjects?: ComputerProjectSource | null;
}): {
  readonly openCreateTeam: () => void;
  readonly openInvite: (organization: WorkspaceContextOrganization) => void;
  readonly dialog: JSX.Element | null;
} {
  const [open, setOpen] = useState<TeamDialog | null>(null);
  const close = (): void => setOpen(null);
  const openCreateTeam = (): void => {
    if (personalOrganizationId !== null)
      setOpen({ kind: 'create', personalOrganizationId });
  };
  const openInvite = (organization: WorkspaceContextOrganization): void =>
    setOpen({ kind: 'invite', organization });
  const dialog =
    accountKey === null || open === null ? null : open.kind === 'create' ? (
      <PersonalTeamUpgradeDialog
        accountKey={accountKey}
        personalOrganizationId={open.personalOrganizationId}
        computerProjects={computerProjects}
        onClose={close}
      />
    ) : (
      <TeamInviteDialog
        accountKey={accountKey}
        organizationId={open.organization.id}
        organizationName={open.organization.name}
        onClose={close}
      />
    );
  return { openCreateTeam, openInvite, dialog };
}
