'use client';

import { useMemo, type JSX } from 'react';
import { z } from 'zod';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { useRouter } from 'next/navigation';
import { createBrowserUpgradeRecovery } from '@canopy/app-state/personal-organization-upgrade';
import { organizationSettingsPath } from '@canopy/ui-app';
import { InviteToOrganizationDialog } from '@canopy/ui-app/sharing/InviteToOrganizationDialog';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import {
  useBrowserUpgradePort,
  type ComputerProjectSource,
} from './browser-upgrade-port';

export interface PersonalTeamUpgradeDialogProps {
  readonly accountKey: string;
  readonly personalOrganizationId: string;
  readonly inviteRequired?: boolean;
  readonly computerProjects?: ComputerProjectSource | null;
  readonly onClose: () => void;
}

export function PersonalTeamUpgradeDialog({
  accountKey,
  personalOrganizationId,
  inviteRequired = false,
  computerProjects,
  onClose,
}: PersonalTeamUpgradeDialogProps): JSX.Element {
  const router = useRouter();
  const { selectOrganizationWhenListed, workspaceContext } =
    useWorkspaceContextOrganizations();
  const port = useBrowserUpgradePort(
    accountKey,
    computerProjects,
    personalOrganizationId,
  );
  const recovery = useMemo(
    () => createBrowserUpgradeRecovery(accountKey),
    [accountKey],
  );
  return (
    <InviteToOrganizationDialog
      key={accountKey}
      target={{ kind: 'personal', personalOrganizationId }}
      port={port}
      accountKey={accountKey}
      recovery={recovery}
      contextOrganizationId={
        workspaceContext.kind === 'organization'
          ? workspaceContext.organizationId
          : undefined
      }
      inviteRequired={inviteRequired}
      readRestartPersonalOrganizationId={async (signal) => {
        const query = new URLSearchParams({ expectedAccountId: accountKey });
        const response = await fetchBackendUrl(
          `/account/organizations?${query}`,
          {
            cache: 'no-store',
            signal,
          },
        );
        if (!response.ok) return null;
        const result = z
          .object({ personalOrganizationId: z.string().uuid() })
          .safeParse(await response.json());
        return result.success ? result.data.personalOrganizationId : null;
      }}
      onPromoted={(outcome) => {
        selectOrganizationWhenListed(outcome.promotion.organizationId);
        router.refresh();
      }}
      onManage={(organizationId) => {
        router.push(organizationSettingsPath(organizationId));
      }}
      onClose={onClose}
    />
  );
}

export interface TeamInviteDialogProps {
  readonly accountKey: string;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly onClose: () => void;
}

export function TeamInviteDialog({
  accountKey,
  organizationId,
  organizationName,
  onClose,
}: TeamInviteDialogProps): JSX.Element {
  const router = useRouter();
  const port = useBrowserUpgradePort(accountKey);
  return (
    <InviteToOrganizationDialog
      key={`${accountKey}:${organizationId}`}
      target={{ kind: 'team', organizationId, organizationName }}
      port={port}
      accountKey={accountKey}
      onManage={(id) => {
        router.push(organizationSettingsPath(id));
      }}
      onClose={onClose}
    />
  );
}
