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

/**
 * Digest reads raise `DigestReadError` / `DigestProfileError` for every
 * "not a member / not featured / no such digest" path. Both are `not_found`
 * so a status code never confirms what the 404 hides. Anything else throws.
 */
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

/**
 * `/account/digests`: the viewer's archive and the on-demand request form's
 * funding. A billing-side failure degrades the form to `unavailable` rather
 * than failing the archive; the payer resolution stays inside that boundary.
 */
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

/**
 * `/account/digests/[digestId]`: the owner's report, its per-org feature
 * state, and its archive neighbors. The read service scopes the lookup to the
 * viewer's own digests, so a guessed id is indistinguishable from a missing
 * one.
 */
export async function readAccountDigestDetail(
  userId: number,
  digestId: string,
): Promise<SettingsReadOutcome<AccountDigestPageData['data']>> {
  const [digest, digests, audiences] = await Promise.all([
    digestReadOrNotFound(() => getUserDigest(userId, digestId)),
    listUserDigests(userId),
    // Its own scoping rejection degrades to "no audiences": the digest read
    // above is the authoritative answer to whether this digest is visible,
    // and racing a second rejection would turn a 404 into a 500.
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

/**
 * The org Digests tab's archive. `null` while the org is lapsed: TeamPage
 * renders its standard lapsed panel and org features pause, so the archive
 * is not read. Members can read the archive but cannot request a digest, so
 * `request` is `null` for them.
 */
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
  // `requireEditableOrg` both re-checks the role and yields the internal org
  // id the payer resolution needs. It runs INSIDE the guarded read: it throws
  // if the org was soft-deleted between the role check and this call, which
  // must hide the form rather than fail the archive. The requester funds an
  // on-demand org report first and spills to the subject org's pool.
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

/**
 * `/organization/[orgId]/digests/[digestId]`: the full org report, scoped to
 * the viewer's membership by `getOrgDigest`. While the org is lapsed only the
 * notice renders, so no report is read. The share path is a bearer capability
 * that `getOrgDigest` withholds from non-editors; the role check and the
 * presence check agree, and both are kept.
 */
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
  /** Share-safe projection: no costs, no share link, no sharing state. */
  digest: DigestReportData;
  neighbors: OrganizationDigestNeighbors;
}

/**
 * A personal digest its owner featured on their profile for this org.
 * Authorization lives in `getFeaturedMemberDigest`: viewer and subject must
 * both be current members, and the digest must be READY with a live feature
 * row. Neighbors walk exactly what this route can serve (`scope: 'featured'`),
 * so Older/Newer never link into a digest the detail would 404.
 */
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
