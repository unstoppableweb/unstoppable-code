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

/**
 * Whether a host shows the top context switcher (CAN-4053, CAN-4057): while
 * the org-projects flag is on, always, so the top of the sidebar never
 * changes shape (decision 2026-11-25). An account with no organizations, a
 * guest, or a signed-out user gets it on Personal; the row's actions still
 * need a signed-in account (`authenticated` on its `orgScoped` actions).
 * Hosts decide this before mounting, so a hidden switcher leaves no wrapper.
 */
export function sidebarContextSwitcherAvailable({
  orgProjectsEnabled,
}: {
  readonly orgProjectsEnabled: boolean;
}): boolean {
  return orgProjectsEnabled;
}

/**
 * The organization actions the context switcher offers for the selected
 * context (CAN-4057). Each field is `null` when that row is hidden.
 */
export interface SidebarContextActions {
  /** Feed: the selected context's activity feed. */
  readonly feedPath: string | null;
  /** Statistics: the selected context's usage statistics. */
  readonly statisticsPath: string | null;
  /**
   * Digests: the selected organization's digests, or in Personal your own
   * (`/account/digests`), each while its digests are on.
   */
  readonly digestsPath: string | null;
  /**
   * Invite teammates: Personal becomes an organization first (`create-team`);
   * an organization the viewer owns or administers takes invitations.
   */
  readonly invite:
    | { readonly kind: 'create-team'; readonly personalOrganizationId: string }
    | {
        readonly kind: 'invite';
        readonly organization: WorkspaceContextOrganization;
      }
    | null;
  /**
   * The selected organization whose AI Credits pool the row opens: OWNER and
   * ADMIN may view it under free app access, independently of purchase grants.
   */
  readonly creditsOrganizationId: string | null;
  /**
   * Organization settings: the selected organization's settings page. Never
   * for Personal, whose settings page is a team-only destination.
   */
  readonly settingsPath: string | null;
  /**
   * Create an organization: every authenticated context, no role gate
   * (CAN-4554). Opens the organization index with its create dialog.
   */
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

/**
 * The switcher's role policy in one place, so both hosts gate the same rows
 * the same way and no host grants a row by merely passing a callback. Row
 * visibility is never an edit grant: each destination authorizes itself.
 *
 * Personal uses the personal organization only while it is selected
 * explicitly; an organization that is not (or no longer) a membership hides
 * every action while the context provider reconciles it, instead of quietly
 * targeting Personal or another organization. Create an organization is
 * the exception: it targets no existing organization, so every signed-in
 * context offers it, including those two.
 */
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
  /** AI Credits are on for this viewer (billing enabled). */
  readonly creditsVisible: boolean;
  /** Organization digests are on for this viewer. */
  readonly digestsVisible?: boolean;
  /** Your own digests are on for this viewer: Personal gets the Digests row. */
  readonly personalDigestsVisible?: boolean;
  /** A host with independently loaded account state must fence stale memberships. */
  readonly authenticated?: boolean;
}): SidebarContextActions {
  if (!authenticated) return NO_ACTIONS;
  const createOrganizationPath = organizationCreatePath();
  if (context.kind === 'personal') {
    const id = normalizePersonalOrganizationId(personalOrganizationId);
    if (id === null) return { ...NO_ACTIONS, createOrganizationPath };
    // The person owns their personal organization, so both pages load.
    return {
      feedPath: organizationPagePath(id, 'feed'),
      statisticsPath: organizationPagePath(id, 'statistics'),
      // Personal's digests are your own, which live under your account.
      digestsPath: personalDigestsVisible
        ? settingsRouteToPath({ scope: 'account', page: 'digests' })
        : null,
      invite: { kind: 'create-team', personalOrganizationId: id },
      creditsOrganizationId: null,
      // A Personal organization's settings page answers 404 by design (it is
      // a team-only destination), so Personal links to none.
      settingsPath: null,
      createOrganizationPath,
    };
  }
  const organization = organizations.find(
    (entry) => entry.id === context.organizationId,
  );
  if (!organization) return { ...NO_ACTIONS, createOrganizationPath };
  const invitable = invitableOrganization(context, organizations);
  // Statistics follows the server's default `usageStatsMinRole` (ADMIN), so a
  // member never gets a row that cannot load. An organization may change that
  // minimum; this row deliberately keeps the default. Lowered to MEMBER, the
  // Feed page's own rail still offers Statistics to members. Raised to OWNER,
  // an admin's row lands on a page their role cannot view (desktop Settings
  // redirects the hidden tab to Feed).
  const managesStatistics =
    organization.role === 'OWNER' || organization.role === 'ADMIN';
  return {
    feedPath: organizationPagePath(organization.id, 'feed'),
    statisticsPath: managesStatistics
      ? organizationPagePath(organization.id, 'statistics')
      : null,
    // Every member reads the digests, as the organization's page allows.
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

/** A switcher page: one of the reading pages its actions open. */
export type SidebarContextPage = 'feed' | 'statistics' | 'digests';

/**
 * Which of the switcher's pages `currentPath` shows for the selected
 * context, or `null` when it shows none of them (another page, another
 * context's page, or a page that context does not offer). Item permalinks
 * count as Timeline and a digest as Digests. Hosts mark the switcher
 * current while it answers one, since nothing else in the sidebar does.
 */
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
  // Statistics and Digests sit under the organization's Timeline path, so
  // they are matched before it, and Timeline only by itself or a permalink.
  if (within(actions.statisticsPath)) return 'statistics';
  if (within(actions.digestsPath)) return 'digests';
  if (
    actions.feedPath !== null &&
    (path === actions.feedPath || path.startsWith(`${actions.feedPath}/feed/`))
  )
    return 'feed';
  return null;
}
