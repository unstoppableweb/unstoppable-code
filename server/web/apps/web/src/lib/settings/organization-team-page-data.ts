import 'server-only';
import type { OrganizationTeamPageData } from '@canopy/protocol/settings';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { isUuid } from '@/lib/uuid';
import {
  listOrganizationsForUser,
  TeamServiceError,
  type getOrganizationDetail,
} from '@/lib/teams/team-service';
import type { OrgTeamsLapseReason } from '@/lib/teams/types';
import {
  readOrganizationSettingsNavData,
  type OrganizationSettingsNavData,
} from '@/lib/settings-nav/load-organization-settings-nav-model';
import {
  SETTINGS_NOT_FOUND,
  settingsReadOk,
  type SettingsReadOutcome,
} from './page-data-outcome';

export interface TeamPageData {
  isPersonal?: boolean;
  detail: Awaited<ReturnType<typeof getOrganizationDetail>>;
  organizations: Awaited<ReturnType<typeof listOrganizationsForUser>>;
  viewerEmail: string;
  billingEnabled: boolean;
  /** Whether organization memory is rolled out for this org. */
  memoryEnabled: boolean;
  /**
   * Whether the org digest archive tab is rolled out. Resolved from the
   * EXISTING `org-digest-list` surface rather than a new flag key, so the tab
   * and the archive route it points at can never bucket differently.
   */
  digestsEnabled: boolean;
  projectsEnabled: boolean;
  /**
   * Whether the org's billing needs an action the viewer can take (no payment
   * method on file while trialing or past-due, and the viewer is OWNER/ADMIN).
   * Drives the attention dot on the top-level Settings tab (which now hosts
   * the Billing subtab) so it is visible from any tab.
   */
  billingNeedsAttention: boolean;
  /**
   * Free app access is on (CAN-3926). The settings page names the Billing
   * subtab "AI Credits" and drops its subscription plan card.
   */
  freeAccess: boolean;
  /**
   * The org has LOST the `teams` capability — its trial ended and no
   * subscription replaced it (CAN-2311) — AND billing is enabled for this
   * viewer, so the lapsed panel it drives has somewhere to send them.
   *
   * Deliberately NOT a `notFound()`: a lapsed org is a real org the viewer
   * really belongs to, and 404-ing it would strand an owner one click away from
   * the billing surface that fixes it. The page renders a lapsed panel instead,
   * with Settings — and so the Billing subtab — still reachable.
   *
   * The `billingEnabled` conjunct keeps ONE page render on ONE LaunchDarkly
   * context: see the reconciliation in `loadOrganizationSettingsNavData`.
   */
  orgLapsed: boolean;
  /** When the trial ended, for the lapsed copy. `null` if never trialed. */
  orgTrialEndedAt: string | null;
  /**
   * Why the org lost `teams`, so the lapsed copy names the right remedy rather
   * than asserting a trial expiry for a past-due or cancelled org. Always
   * `null` now that no organization lapses (kept for shipped hosts).
   */
  orgLapseReason: OrgTeamsLapseReason | null;
  /** Cheapest plan name that restores `teams`, for the CTA. */
  requiredPlanName: string | null;
  /**
   * The request came from a phone or tablet browser, which cannot open the
   * desktop app. Derived from the user agent on the server so the first render
   * and hydration agree.
   */
  mobileBrowser: boolean;
}

/** Reads one organization's rail data for a viewer (cached per request on web). */
export type OrganizationNavigationReader = (
  user: CurrentAccountUser,
  orgId: string,
) => Promise<OrganizationSettingsNavData | null>;

export interface OrganizationTeamPageReadOptions {
  /** Feed, a feed permalink, and Statistics also serve personal orgs. */
  readonly allowPersonal?: boolean;
  /** The request came from a phone or tablet browser. */
  readonly mobileBrowser: boolean;
  /**
   * The web loader passes its request-cached reader so the layout's rail and
   * the page share one read. Defaults to the uncached explicit-viewer read.
   */
  readonly readNavigation?: OrganizationNavigationReader;
}

/**
 * The authorized reads every TeamPage-backed organization tab shares: the
 * org detail and rail gates (membership required), the viewer's switcher
 * list, and the viewer email that marks their own member row. A malformed id,
 * a non-member, or a personal org on a route that does not serve one is
 * `not_found`; the web loader turns that into `notFound()`.
 */
export async function readOrganizationTeamPageData(
  user: CurrentAccountUser,
  orgId: string,
  options: OrganizationTeamPageReadOptions,
): Promise<SettingsReadOutcome<TeamPageData>> {
  if (!isUuid(orgId)) return SETTINGS_NOT_FOUND;
  const readNavigation =
    options.readNavigation ?? readOrganizationSettingsNavData;

  try {
    const [navigationData, organizations] = await Promise.all([
      readNavigation(user, orgId),
      listOrganizationsForUser(user),
    ]);
    if (!navigationData) return SETTINGS_NOT_FOUND;
    const isPersonal = navigationData.detail.isPersonal === true;
    if (isPersonal && options.allowPersonal !== true) {
      return SETTINGS_NOT_FOUND;
    }
    return settingsReadOk({
      ...navigationData,
      isPersonal,
      organizations,
      viewerEmail: user.email,
      mobileBrowser: options.mobileBrowser,
    });
  } catch (error) {
    // Non-members (and permission failures) surface as not found rather than
    // a leaked error; anything unexpected is rethrown for the error boundary.
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}

/** The portable `OrganizationTeamPageData` DTO for one loaded team page. */
export function toOrganizationTeamPageDto(
  data: TeamPageData,
): OrganizationTeamPageData {
  return {
    detail: data.detail,
    organizations: data.organizations,
    viewerEmail: data.viewerEmail,
    billingEnabled: data.billingEnabled,
    memoryEnabled: data.memoryEnabled,
    digestsEnabled: data.digestsEnabled,
    projectsEnabled: data.projectsEnabled,
    billingNeedsAttention: data.billingNeedsAttention,
    freeAccess: data.freeAccess,
    lapsed: data.orgLapsed
      ? {
          trialEndedAt: data.orgTrialEndedAt,
          lapseReason: data.orgLapseReason,
          requiredPlanName: data.requiredPlanName,
        }
      : null,
    mobileBrowser: data.mobileBrowser,
  };
}
