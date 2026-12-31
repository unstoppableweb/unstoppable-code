'use client';

import { useState, type JSX } from 'react';
import dynamic from 'next/dynamic';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import type { ComputerProjectSource } from './browser-upgrade-port';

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

export function useWebTeamDialogs({
  accountKey,
  personalOrganizationId,
  computerProjects,
}: {
  readonly accountKey: string | null;
  readonly personalOrganizationId: string | null;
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
