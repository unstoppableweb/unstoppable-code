import {
  normalizePersonalOrganizationId,
  type WorkspaceContext,
  type WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';
import {
  isReadingSettingsPath,
  settingsRouteToPath,
} from '@canopy/protocol/settings/route-paths';
import {
  invitableOrganization,
  organizationCreatePath,
  organizationSettingsPath,
} from './AccountMenuActivityItem';

export function sidebarContextSwitcherAvailable({
  orgProjectsEnabled,
}: {
  readonly orgProjectsEnabled: boolean;
}): boolean {
  return orgProjectsEnabled;
}

export interface SidebarContextActions {
  readonly feedPath: string | null;
  readonly statisticsPath: string | null;
  readonly digestsPath: string | null;
  readonly invite:
    | { readonly kind: 'create-team'; readonly personalOrganizationId: string }
    | {
        readonly kind: 'invite';
        readonly organization: WorkspaceContextOrganization;
      }
    | null;
  readonly creditsOrganizationId: string | null;
  readonly settingsPath: string | null;
  readonly createOrganizationPath: string | null;
}

const NO_ACTIONS: SidebarContextActions = {
  feedPath: null,
  statisticsPath: null,
  digestsPath: null,
  invite: null,
  creditsOrganizationId: null,
  settingsPath: null,
  createOrganizationPath: null,
};

export function resolveSidebarContextActions({
  context,
  organizations,
  personalOrganizationId,
  creditsVisible,
  digestsVisible = false,
  personalDigestsVisible = false,
  authenticated = true,
}: {
  readonly context: WorkspaceContext;
  readonly organizations: readonly WorkspaceContextOrganization[];
  readonly personalOrganizationId: string | null;
  readonly creditsVisible: boolean;
  readonly digestsVisible?: boolean;
  readonly personalDigestsVisible?: boolean;
  readonly authenticated?: boolean;
}): SidebarContextActions {
  if (!authenticated) return NO_ACTIONS;
  const createOrganizationPath = organizationCreatePath();
  if (context.kind === 'personal') {
    const id = normalizePersonalOrganizationId(personalOrganizationId);
    if (id === null) return { ...NO_ACTIONS, createOrganizationPath };
    return {
      feedPath: organizationPagePath(id, 'feed'),
      statisticsPath: organizationPagePath(id, 'statistics'),
      digestsPath: personalDigestsVisible
        ? settingsRouteToPath({ scope: 'account', page: 'digests' })
        : null,
      invite: { kind: 'create-team', personalOrganizationId: id },
      creditsOrganizationId: null,
      settingsPath: null,
      createOrganizationPath,
    };
  }
  const organization = organizations.find(
    (entry) => entry.id === context.organizationId,
  );
  if (!organization) return { ...NO_ACTIONS, createOrganizationPath };
  const invitable = invitableOrganization(context, organizations);
  const managesStatistics =
    organization.role === 'OWNER' || organization.role === 'ADMIN';
  return {
    feedPath: organizationPagePath(organization.id, 'feed'),
    statisticsPath: managesStatistics
      ? organizationPagePath(organization.id, 'statistics')
      : null,
    digestsPath: digestsVisible
      ? organizationPagePath(organization.id, 'digests')
      : null,
    invite: invitable ? { kind: 'invite', organization: invitable } : null,
    creditsOrganizationId:
      creditsVisible &&
      (organization.role === 'OWNER' || organization.role === 'ADMIN')
        ? organization.id
        : null,
    settingsPath: organizationSettingsPath(organization.id),
    createOrganizationPath,
  };
}

function organizationPagePath(
  organizationId: string,
  page: 'feed' | 'statistics' | 'digests',
): string {
  return settingsRouteToPath({ scope: 'organization', organizationId, page });
}

export type SidebarContextPage = 'feed' | 'statistics' | 'digests';

export function currentSidebarContextPage(
  actions: Pick<
    SidebarContextActions,
    'feedPath' | 'statisticsPath' | 'digestsPath'
  >,
  currentPath: string | null | undefined,
): SidebarContextPage | null {
  if (!currentPath || !isReadingSettingsPath(currentPath)) return null;
  const path = (currentPath.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
  const within = (base: string | null): boolean =>
    base !== null && (path === base || path.startsWith(`${base}/`));
  if (within(actions.statisticsPath)) return 'statistics';
  if (within(actions.digestsPath)) return 'digests';
  if (
    actions.feedPath !== null &&
    (path === actions.feedPath || path.startsWith(`${actions.feedPath}/feed/`))
  )
    return 'feed';
  return null;
}
