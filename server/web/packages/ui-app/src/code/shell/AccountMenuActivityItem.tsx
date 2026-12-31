'use client';

import type { JSX } from 'react';
import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';
import { MenuItem, MenuItemIcon } from '@canopy/ui-shared/components';
import {
  BarChart3,
  FeedIcon,
  FileText,
  Plus,
  UserPlus,
} from '@canopy/ui-shared/icons/AppIcons';

const ORGANIZATIONS_PATH = '/organization';

export function organizationSettingsPath(organizationId: string): string {
  return `${ORGANIZATIONS_PATH}/${encodeURIComponent(organizationId)}/settings`;
}

export function organizationCreatePath(): string {
  return `${ORGANIZATIONS_PATH}?create=1`;
}

export function invitableOrganization(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
): WorkspaceContextOrganization | null {
  if (context.kind !== 'organization') return null;
  const organization = organizations.find(
    (entry) => entry.id === context.organizationId,
  );
  return organization?.role === 'OWNER' || organization?.role === 'ADMIN'
    ? organization
    : null;
}

export function SidebarFeedMenuItem({
  path,
  onOpenPath,
  current = false,
}: {
  readonly path: string;
  readonly onOpenPath: (path: string) => void;
  readonly current?: boolean;
}): JSX.Element {
  return (
    <MenuItem
      onClick={(): void => onOpenPath(path)}
      selected={current}
      aria-current={current ? 'page' : undefined}
      data-testid="account-personal-activity-row"
    >
      <MenuItemIcon>
        <FeedIcon />
      </MenuItemIcon>
      Timeline
    </MenuItem>
  );
}

export function SidebarStatisticsMenuItem({
  path,
  onOpenPath,
  current = false,
}: {
  readonly path: string;
  readonly onOpenPath: (path: string) => void;
  readonly current?: boolean;
}): JSX.Element {
  return (
    <MenuItem
      onClick={(): void => onOpenPath(path)}
      selected={current}
      aria-current={current ? 'page' : undefined}
      data-testid="account-context-statistics-row"
    >
      <MenuItemIcon>
        <BarChart3 size="xl" />
      </MenuItemIcon>
      Statistics
    </MenuItem>
  );
}

export function SidebarDigestsMenuItem({
  path,
  onOpenPath,
  current = false,
}: {
  readonly path: string;
  readonly onOpenPath: (path: string) => void;
  readonly current?: boolean;
}): JSX.Element {
  return (
    <MenuItem
      onClick={(): void => onOpenPath(path)}
      selected={current}
      aria-current={current ? 'page' : undefined}
      data-testid="account-context-digests-row"
    >
      <MenuItemIcon>
        <FileText size="xl" />
      </MenuItemIcon>
      Digests
    </MenuItem>
  );
}

export function SidebarInviteTeamMenuItem({
  kind,
  onClick,
}: {
  readonly kind: 'create-team' | 'invite';
  readonly onClick: () => void;
}): JSX.Element {
  return (
    <MenuItem
      onClick={onClick}
      data-testid={
        kind === 'create-team'
          ? 'account-create-team-row'
          : 'account-invite-team-row'
      }
    >
      <MenuItemIcon>
        <UserPlus size="xl" />
      </MenuItemIcon>
      Invite teammates
    </MenuItem>
  );
}

export function SidebarCreateOrganizationMenuItem({
  onClick,
}: {
  readonly onClick: () => void;
}): JSX.Element {
  return (
    <MenuItem
      onClick={onClick}
      data-testid="sidebar-context-create-organization"
    >
      <MenuItemIcon>
        <Plus size="xl" />
      </MenuItemIcon>
      Create an organization
    </MenuItem>
  );
}
