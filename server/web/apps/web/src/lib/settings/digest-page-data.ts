import 'server-only';
import type {
  AccountDigestPageData,
  AccountDigestsPageData,
  OrganizationDigestNeighbors,
  OrganizationDigestPageData,
  OrganizationDigestsPageData,
  DigestReportData,
} from '@canopy/protocol/settings';
import {
  DigestReadError,
  getOrgDigest,
  getUserDigest,
  listOrgDigests,
  listUserDigests,
} from '@/lib/digests/digest-read-service';
import {
  DigestProfileError,
  getFeaturedMemberDigest,
  listDigestProfileAudiences,
  listMemberProfileDigests,
} from '@/lib/digests/digest-profile-service';
import { readDigestBillingForPage } from '@/lib/digests/digest-billing-page-read';
import { resolveDigestPayer } from '@/lib/digests/digest-billing';
import { requireEditableOrg } from '@/lib/digests/preferences-service';
import { canEditOrg } from '@/lib/teams/team-permissions';
import { digestNeighbors } from '@/components/digests/digest-detail-navigation';
import type { TeamPageData } from './organization-team-page-data';
import {
  SETTINGS_NOT_FOUND,
  settingsReadOk,
  type SettingsReadOutcome,
} from './page-data-outcome';

async function digestReadOrNotFound<T>(
  read: () => Promise<T>,
): Promise<SettingsReadOutcome<T>> {
  try {
    return settingsReadOk(await read());
  } catch (error) {
    if (
      error instanceof DigestReadError ||
      error instanceof DigestProfileError
    ) {
      return SETTINGS_NOT_FOUND;
    }
    throw error;
  }
}

function neighborIds(
  digests: Parameters<typeof digestNeighbors>[0],
  externalId: string,
): OrganizationDigestNeighbors {
  const neighbors = digestNeighbors(digests, externalId);
  return {
    olderId: neighbors.older?.externalId ?? null,
    newerId: neighbors.newer?.externalId ?? null,
  };
}

export async function readAccountDigestArchive(
  userId: number,
): Promise<AccountDigestsPageData['data']> {
  const [digests, billing] = await Promise.all([
    listUserDigests(userId),
    readDigestBillingForPage(() =>
      resolveDigestPayer({
        subjectType: 'USER',
        subjectId: userId,
        cadence: 'ON_DEMAND',
        requestedByUserId: userId,
      }),
    ),
  ]);
  return { digests, billing };
}

export async function readAccountDigestDetail(
  userId: number,
  digestId: string,
): Promise<SettingsReadOutcome<AccountDigestPageData['data']>> {
  const [digest, digests, audiences] = await Promise.all([
    digestReadOrNotFound(() => getUserDigest(userId, digestId)),
    listUserDigests(userId),
    listDigestProfileAudiences(userId, digestId).catch((error: unknown) => {
      if (error instanceof DigestProfileError) return [];
      throw error;
    }),
  ]);
  if (digest.status !== 'ok') return digest;
  const neighbors = neighborIds(digests, digest.data.externalId);
  return settingsReadOk({
    digest: digest.data,
    audiences,
    neighbors: {
      olderDigestId: neighbors.olderId,
      newerDigestId: neighbors.newerId,
    },
  });
}

type OrganizationDigestArchive = OrganizationDigestsPageData['archive'];

export async function readOrganizationDigestArchive(
  userId: number,
  orgId: string,
  team: Pick<TeamPageData, 'orgLapsed' | 'detail'>,
): Promise<SettingsReadOutcome<OrganizationDigestArchive>> {
  if (team.orgLapsed) return settingsReadOk(null);
  const digests = await digestReadOrNotFound(() =>
    listOrgDigests(userId, orgId),
  );
  if (digests.status !== 'ok') return digests;
  if (!canEditOrg(team.detail.viewerRole)) {
    return settingsReadOk({ digests: digests.data, request: null });
  }
  const billing = await readDigestBillingForPage(async () =>
    resolveDigestPayer({
      subjectType: 'ORGANIZATION',
      subjectId: await requireEditableOrg(userId, orgId),
      cadence: 'ON_DEMAND',
      requestedByUserId: userId,
    }),
  );
  return settingsReadOk({
    digests: digests.data,
    request:
      billing.status === 'ok'
        ? { status: 'ok', credits: billing.billing }
        : { status: 'unavailable' },
  });
}

export async function readOrganizationDigestPageData(
  userId: number,
  orgId: string,
  digestId: string,
  team: Pick<
    TeamPageData,
    | 'detail'
    | 'orgLapsed'
    | 'orgTrialEndedAt'
    | 'orgLapseReason'
    | 'requiredPlanName'
  >,
): Promise<SettingsReadOutcome<OrganizationDigestPageData>> {
  const canEdit = canEditOrg(team.detail.viewerRole);
  const organization = {
    id: team.detail.id,
    name: team.detail.name,
    viewerRole: team.detail.viewerRole,
  };
  if (team.orgLapsed) {
    return settingsReadOk({
      organization,
      canEdit,
      lapsed: {
        trialEndedAt: team.orgTrialEndedAt,
        lapseReason: team.orgLapseReason,
        requiredPlanName: team.requiredPlanName,
      },
      report: null,
    });
  }
  const [digest, digests] = await Promise.all([
    digestReadOrNotFound(() => getOrgDigest(userId, orgId, digestId)),
    listOrgDigests(userId, orgId),
  ]);
  if (digest.status !== 'ok') return digest;
  return settingsReadOk({
    organization,
    canEdit,
    lapsed: null,
    report: {
      digest: digest.data,
      neighbors: neighborIds(digests, digest.data.externalId),
      share:
        canEdit && digest.data.sharePath !== undefined
          ? {
              sharePath: digest.data.sharePath,
              sharingEnabled: digest.data.sharingEnabled === true,
            }
          : null,
    },
  });
}

export interface FeaturedMemberDigestRead {
  digest: DigestReportData;
  neighbors: OrganizationDigestNeighbors;
}

export async function readFeaturedMemberDigest(input: {
  viewerUserId: number;
  organizationExternalId: string;
  memberExternalId: string;
  digestExternalId: string;
}): Promise<SettingsReadOutcome<FeaturedMemberDigestRead>> {
  const result = await digestReadOrNotFound(() =>
    Promise.all([
      getFeaturedMemberDigest(input),
      listMemberProfileDigests({
        viewerUserId: input.viewerUserId,
        organizationExternalId: input.organizationExternalId,
        memberExternalId: input.memberExternalId,
        scope: 'featured',
      }),
    ]),
  );
  if (result.status !== 'ok') return result;
  const [digest, siblings] = result.data;
  return settingsReadOk({
    digest,
    neighbors: neighborIds(siblings, digest.externalId),
  });
}
