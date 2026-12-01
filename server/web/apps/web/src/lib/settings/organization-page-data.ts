import 'server-only';
import { tryAuthorizeOrgTranscriptAccess } from '@/lib/org-transcripts/authz';
import type {
  OrganizationInvoicePageData,
  OrganizationMemberPageData,
  OrganizationMemberProfileEditTarget,
} from '@canopy/protocol/settings';
import type { MemberProfileHeader } from '@canopy/protocol/team';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { isUuid } from '@/lib/uuid';
import {
  getMemberJoinedAt,
  getOrganizationDetail,
  TeamServiceError,
} from '@/lib/teams/team-service';
import { canEditOrg, canManageMembers } from '@/lib/teams/team-permissions';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import {
  LEGACY_LAPSE,
  LEGACY_ORG_LAPSED,
  LEGACY_REQUIRED_PLAN_NAME,
} from '@/lib/billing/legacy-wire-constants';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import {
  DigestProfileError,
  hasFeaturedMemberDigests,
} from '@/lib/digests/digest-profile-service';
import { resolveFeedScope } from '@/lib/feed/feed-scope';
import { getFeedItemPermalink } from '@/lib/feed/feed-service';
import { getOrgInvoice } from '@/lib/billing/invoice-service';
import {
  SETTINGS_NOT_FOUND,
  settingsFlagUser,
  settingsReadOk,
  type SettingsReadOutcome,
  type SettingsViewer,
} from './page-data-outcome';

/**
 * Whether a feed item resolves within the viewer's scope of this org. An
 * unknown id, an item outside the org, or a scope the viewer cannot read is
 * `false`; unexpected failures throw. Callers skip this for a lapsed org,
 * which renders the lapsed panel instead of the feed (CAN-2311):
 * `resolveFeedScope` throws for a lapsed org, and treating that as a missing
 * item would 404 the state the lapsed panel exists to show.
 */
export async function hasFeedItemPermalink(
  userId: number,
  orgId: string,
  itemId: string,
): Promise<boolean> {
  try {
    const scope = await resolveFeedScope(userId, orgId, null);
    return (await getFeedItemPermalink(scope, itemId)) !== null;
  } catch (error) {
    if (error instanceof TeamServiceError) return false;
    throw error;
  }
}

/** `MemberProfilePageData` as the member profile route renders it. */
export type MemberProfilePageData = OrganizationMemberPageData;

/**
 * `/organization/[orgId]/members/[userId]`: validates both ids, resolves the
 * org detail (which authorizes membership; personal orgs are refused), and
 * reads the subject out of `detail.members`. Every gate (bad id, non-member
 * viewer, unknown subject) is `not_found`, so the page never leaks who
 * exists.
 */
export async function readMemberProfilePageData(
  viewer: SettingsViewer,
  orgId: string,
  userId: string,
  options: { mobileBrowser: boolean },
): Promise<SettingsReadOutcome<MemberProfilePageData>> {
  if (!isUuid(orgId) || !isUuid(userId)) return SETTINGS_NOT_FOUND;
  const user: CurrentAccountUser = viewer.user;

  try {
    const detail = await getOrganizationDetail(user, orgId);

    const subject = detail.members.find((member) => member.id === userId);
    if (!subject) return SETTINGS_NOT_FOUND;

    const joinedAt = await getMemberJoinedAt(orgId, userId);

    const member: MemberProfileHeader = {
      id: subject.id,
      name: subject.name,
      email: subject.email,
      image: subject.image,
      role: subject.role,
      memberSinceIso: joinedAt.toISOString(),
    };

    // `isOwnProfile` wins so an admin viewing their own org profile still edits
    // their real global identity, never a self-override. Otherwise any
    // OWNER/ADMIN gets the org-scoped override transport; everyone else is
    // read-only.
    const isOwnProfile = user.externalId === userId;

    const digestsEnabled = await isDigestsEnabled('digest-list');

    // The featured-digest probe stays behind the flag (two queries per render
    // otherwise) and is skipped for your own profile. It says "no" by
    // THROWING `DigestProfileError`, which must fail closed (no tab) rather
    // than fail a profile that has nothing to do with digests.
    const showDigestsTab =
      digestsEnabled &&
      (isOwnProfile ||
        (await hasFeaturedMemberDigests({
          organizationExternalId: orgId,
          memberExternalId: userId,
        }).catch((error: unknown) => {
          if (error instanceof DigestProfileError) return false;
          throw error;
        })));
    const editContext: OrganizationMemberProfileEditTarget | null = isOwnProfile
      ? { mode: 'self' }
      : canManageMembers(detail.viewerRole)
        ? { mode: 'org-member', orgId, userId }
        : null;

    return settingsReadOk({
      org: { id: detail.id, name: detail.name },
      member,
      viewerCanViewStats: detail.canViewUsageStats,
      viewerCanViewTranscripts:
        (await tryAuthorizeOrgTranscriptAccess(user.id, orgId)) !== null,
      editContext,
      // compat: shipped hosts read these; no organization lapses.
      orgLapsed: LEGACY_ORG_LAPSED,
      orgTrialEndedAt: null,
      orgLapseReason: LEGACY_LAPSE,
      requiredPlanName: LEGACY_REQUIRED_PLAN_NAME,
      viewerCanEditOrg: canEditOrg(detail.viewerRole),
      showDigestsTab,
      isOwnProfile,
      mobileBrowser: options.mobileBrowser,
    });
  } catch (error) {
    // Non-members and permission failures surface as not found rather than a
    // leaked error; anything unexpected is rethrown for the error boundary.
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}

/**
 * `/organization/[orgId]/billing/invoices/[invoiceId]`. EVERYTHING that is not
 * an authorized view is `not_found` — flag off, non-member, MEMBER role, and
 * unknown id alike — so an org invoice URL leaks nothing about whether the org
 * or the invoice exists. `getOrgInvoice` enforces membership and OWNER/ADMIN.
 * Anything other than a `TeamServiceError` is rethrown ON PURPOSE so an outage
 * is never reported as "no such invoice".
 */
export async function readOrganizationInvoicePageData(
  viewer: SettingsViewer,
  orgId: string,
  invoiceId: string,
): Promise<SettingsReadOutcome<OrganizationInvoicePageData>> {
  if (!(await isCanopyBillingEnabledForBrowserUser(settingsFlagUser(viewer)))) {
    return SETTINGS_NOT_FOUND;
  }
  try {
    const invoice = await getOrgInvoice(
      { id: viewer.user.id },
      orgId,
      invoiceId,
    );
    return invoice ? settingsReadOk({ invoice }) : SETTINGS_NOT_FOUND;
  } catch (error) {
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}
