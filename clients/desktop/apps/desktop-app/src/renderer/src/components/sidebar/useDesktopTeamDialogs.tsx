import { useState, type JSX } from 'react';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import {
  DesktopCreateTeamDialog,
  DesktopInviteTeamDialog,
} from './DesktopCreateTeamDialog';

export interface DesktopTeamDialogsOptions {
  readonly accountId: string | null;
  readonly personalOrganizationId: string | null;
}

type TeamDialog = { readonly accountId: string } & (
  | { readonly kind: 'create'; readonly personalOrganizationId: string }
  | {
      readonly kind: 'invite';
      readonly organization: WorkspaceContextOrganization;
    }
);

export interface DesktopTeamDialogs {
  readonly openCreateTeam: (() => void) | undefined;
  readonly openInvite:
    | ((organization: WorkspaceContextOrganization) => void)
    | undefined;
  readonly dialog: JSX.Element | null;
}

export function useDesktopTeamDialogs({
  accountId,
  personalOrganizationId,
}: DesktopTeamDialogsOptions): DesktopTeamDialogs {
  const [open, setOpen] = useState<TeamDialog | null>(null);
  if (open !== null && open.accountId !== accountId) setOpen(null);
  const close = (): void => setOpen(null);
  const dialog =
    accountId === null ||
    open === null ||
    open.accountId !== accountId ? null : open.kind === 'create' ? (
      <DesktopCreateTeamDialog
        accountId={accountId}
        personalOrganizationId={open.personalOrganizationId}
        onClose={close}
      />
    ) : (
      <DesktopInviteTeamDialog
        accountId={accountId}
        organizationId={open.organization.id}
        organizationName={open.organization.name}
        onClose={close}
      />
    );
  return {
    openCreateTeam:
      accountId !== null && personalOrganizationId !== null
        ? (): void =>
            setOpen({ accountId, kind: 'create', personalOrganizationId })
        : undefined,
    openInvite:
      accountId !== null
        ? (organization): void =>
            setOpen({ accountId, kind: 'invite', organization })
        : undefined,
    dialog,
  };
}
