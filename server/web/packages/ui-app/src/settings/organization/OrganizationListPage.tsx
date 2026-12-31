'use client';

import { useCallback, useEffect, useState, type JSX } from 'react';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { Button } from '@canopy/ui-shared/components';
import { Plus } from '@canopy/ui-shared/icons/AppIcons';
import {
  useSettingsRouter,
  useSettingsSearchParams,
  useSettingsWorkspaceContext,
} from '../host';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import { SettingsPageNotice } from '../layout/settings-page-notice';
import type { SettingsPageProps } from '../pages/page-props';
import { CreateTeamDialog } from './create-team-dialog';
import { useMembershipChangeFollowUp } from './membership-change';
import { OrganizationListHeader } from './organization-list-header';
import { searchFlagIsSet } from './team-page-props';
import { TeamPanel, type TeamPanelState } from './team-panel';

const ORGANIZATIONS_PATH = settingsRouteToPath({ scope: 'organizations' });

export function OrganizationListPage({
  page,
}: SettingsPageProps<'organization.list'>): JSX.Element {
  const router = useSettingsRouter();
  const searchParams = useSettingsSearchParams();
  const followMembershipChange = useMembershipChangeFollowUp();
  const { selectOrganization } = useSettingsWorkspaceContext();
  const createOnLoad = searchFlagIsSet(searchParams.getAll('create'), {
    allowRepeated: false,
  });
  const { organizations, invitations } = page.data;
  const [showCreateAction, setShowCreateAction] = useState(
    organizations !== undefined &&
      invitations !== undefined &&
      organizations.length > 0,
  );
  const [creating, setCreating] = useState(createOnLoad);
  const [openedByFlag, setOpenedByFlag] = useState(createOnLoad);
  useEffect(() => {
    if (!createOnLoad) return;
    setCreating(true);
    setOpenedByFlag(true);
  }, [createOnLoad]);
  const startCreating = useCallback((): void => setCreating(true), []);
  const handleListState = useCallback(
    ({ status, hasOrgs }: TeamPanelState): void =>
      setShowCreateAction(status === 'ready' && hasOrgs),
    [],
  );

  return (
    <SettingsPageColumn as="main">
      <OrganizationListHeader
        actions={
          showCreateAction ? (
            <Button
              variant="secondary"
              size="compact"
              onClick={startCreating}
              data-testid="team-panel-create"
            >
              <Plus size={14} />
              New organization
            </Button>
          ) : undefined
        }
      />
      <SettingsPageNotice />
      <TeamPanel
        initialOrganizations={organizations}
        initialInvitations={invitations}
        onCreate={startCreating}
        onStateChange={handleListState}
      />
      {creating && (
        <CreateTeamDialog
          onClose={() => {
            setCreating(false);
            if (!openedByFlag) return;
            setOpenedByFlag(false);
            router.replace(ORGANIZATIONS_PATH);
          }}
          onCreated={(detail) => {
            setCreating(false);
            const replace = openedByFlag;
            setOpenedByFlag(false);
            selectOrganization(detail.id);
            followMembershipChange(
              `/organization/${detail.id}/members?invite=1`,
              { replace },
            );
          }}
        />
      )}
    </SettingsPageColumn>
  );
}
