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

export type MemberProfilePageData = OrganizationMemberPageData;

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

    const isOwnProfile = user.externalId === userId;

    const digestsEnabled = await isDigestsEnabled('digest-list');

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
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}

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
