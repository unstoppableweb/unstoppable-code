import { randomUUID } from 'node:crypto';
import { digestSharePath } from '@canopy/protocol/digests';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { decryptDigestBody } from './digest-crypto';
import { canEditOrg, canViewUsageStats } from '@/lib/teams/team-permissions';
import { resolveUsageStatsMinRole } from '@/lib/teams/team-service';
import { isUuid } from '@/lib/uuid';
import type {
  DigestArchiveItem,
  DigestReportData,
} from './digest-profile-contracts';

export class DigestReadError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Every digest identifier in this module is a `@db.Uuid` column, so a
 * malformed value makes Prisma throw P2023 instead of simply not matching.
 * P2023 is not a `DigestReadError`, so it escaped as a 500 (and, on the
 * sharing routes, as a misleading `400 Invalid sharing update`) where a 404 is
 * the honest answer. Validate the shape before it reaches a query.
 */
function requireDigestUuid(value: string): string {
  if (!isUuid(value)) throw new DigestReadError(404, 'Digest not found');
  return value;
}

const listSelect = {
  externalId: true,
  cadence: true,
  periodStart: true,
  periodEnd: true,
  headline: true,
  variant: true,
  status: true,
  billedCredits: true,
  createdAt: true,
} as const;

/**
 * Generic over the row so the caller keeps `externalId` / `cadence` /
 * `headline` / `status` in the returned type. A `Record<string, unknown>`
 * intersection here erased every selected column except the three dates, which
 * left the list surfaces unable to bind to their own payload.
 */
function serializeList<
  TRow extends {
    periodStart: Date;
    periodEnd: Date;
    createdAt: Date;
    billedCredits?: { toNumber(): number } | null;
  },
>(
  rows: TRow[],
  options: { includeCosts: boolean },
): Array<
  Omit<TRow, 'periodStart' | 'periodEnd' | 'createdAt' | 'billedCredits'> & {
    periodStart: string;
    periodEnd: string;
    createdAt: string;
    billedCredits: number | null;
  }
> {
  return rows.map((row) => ({
    ...row,
    periodStart: row.periodStart.toISOString(),
    periodEnd: row.periodEnd.toISOString(),
    createdAt: row.createdAt.toISOString(),
    // Projected out below the threshold, exactly as `serializeDigest` does for
    // the detail view. `includeCosts` is required rather than defaulted: the
    // archive leaked per-report spend to every org MEMBER precisely because the
    // list path silently inherited the permissive behavior.
    billedCredits: options.includeCosts
      ? (row.billedCredits?.toNumber() ?? null)
      : null,
  }));
}

/** Rows the archive shows that are NOT a readable digest. */
const UNREADABLE_ON_DEMAND_STATUSES = [
  'PENDING',
  'GENERATING',
  'SKIPPED_EMPTY',
  'FAILED',
] as const;

/** How many readable digests one archive page holds. */
const READY_PAGE_SIZE = 100;

/**
 * How many unreadable on-demand rows may share that page.
 *
 * Bounded separately, and deliberately small. These rows have no content to
 * read; they exist so a user can see that a request they just made is in
 * flight, or that it failed. Ordering the whole archive by `createdAt desc` to
 * surface them let them CROWD OUT the readable history instead: `FAILED` and
 * `SKIPPED_EMPTY` rows are listed indefinitely, and the attempt budget permits
 * `limit * 3` per window (75 on `enterprise`), so a burst of failures could
 * occupy most of a 100-row page ahead of every scheduled digest.
 *
 * Two bounded queries rather than one sort: readable digests keep their
 * chronological `periodStart desc` order and their full page, while recent
 * unreadable rows are hoisted above them without letting a run of failed
 * requests crowd out readable history.
 */
const UNREADABLE_PAGE_SIZE = 20;

interface DigestArchiveQuery {
  userId?: number;
  organizationId?: number;
}

/**
 * One archive page: recent unreadable on-demand rows first, then the readable
 * history.
 *
 * `periodStart desc` alone buried a request made over an OLD range — which the
 * 90-day on-demand window explicitly allows — mid-list, defeating the reason
 * unreadable rows are listed at all. Sorting everything by `createdAt desc`
 * fixed that but created the crowding described above. Splitting the two
 * concerns gives each its own ordering and its own bound.
 *
 * Both reads run inside ONE `RepeatableRead` transaction, which is what makes
 * the split safe. The predicates are disjoint within a single snapshot, but not
 * across two: the queries the split replaced were one statement, and issuing
 * them independently under the default `READ COMMITTED` gives each its own
 * snapshot. A worker committing `GENERATING → READY` between them would then
 * either return the same digest from BOTH queries — rendering it twice, once as
 * a dead "Generating…" row and once as a link, with a duplicate React key,
 * since `DigestList` keys on `externalId` — or from NEITHER, dropping it from
 * the page. `RepeatableRead` pins one snapshot for the transaction, restoring
 * the atomicity the single query had. Read-only, two indexed reads, so the
 * transaction is cheap and cannot conflict.
 */
async function listDigestArchive(
  subject: DigestArchiveQuery,
  options: { includeCosts: boolean },
) {
  const [unreadable, ready] = await prisma.$transaction(
    async (tx) => [
      await tx.digest.findMany({
        where: {
          ...subject,
          cadence: 'ON_DEMAND',
          status: { in: [...UNREADABLE_ON_DEMAND_STATUSES] },
        },
        select: listSelect,
        orderBy: { createdAt: 'desc' },
        take: UNREADABLE_PAGE_SIZE,
      }),
      await tx.digest.findMany({
        where: { ...subject, status: 'READY' },
        select: listSelect,
        orderBy: [{ periodStart: 'desc' }, { createdAt: 'desc' }],
        take: READY_PAGE_SIZE,
      }),
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  return serializeList([...unreadable, ...ready], options);
}

export interface DigestArchivePageInput {
  /** The last returned digest's external ID; null starts the archive. */
  cursor: string | null;
  limit: number;
}

/**
 * One page of the same archive, for callers that page it all the way down.
 * READY digests follow the web order with a row-id tie-break and are read by
 * keyset rather than the 100-row cap. The web list's recent in-flight and
 * failed on-demand rows come back separately, on the first page only, so a
 * request that finishes between pages cannot shift the cursor. Returns null
 * for a cursor that is not a READY digest in this archive.
 */
async function listDigestArchivePage(
  subject: DigestArchiveQuery,
  options: { includeCosts: boolean } & DigestArchivePageInput,
) {
  return prisma.$transaction(
    async (tx) => {
      let after: Prisma.DigestWhereInput = {};
      if (options.cursor !== null) {
        const anchor = await tx.digest.findFirst({
          where: { ...subject, status: 'READY', externalId: options.cursor },
          select: { id: true, periodStart: true, createdAt: true },
        });
        if (anchor === null) return null;
        after = {
          OR: [
            { periodStart: { lt: anchor.periodStart } },
            {
              periodStart: anchor.periodStart,
              createdAt: { lt: anchor.createdAt },
            },
            {
              periodStart: anchor.periodStart,
              createdAt: anchor.createdAt,
              id: { lt: anchor.id },
            },
          ],
        };
      }
      const ready = await tx.digest.findMany({
        where: { ...subject, status: 'READY', ...after },
        select: listSelect,
        orderBy: [
          { periodStart: 'desc' },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        take: options.limit + 1,
      });
      const inFlight =
        options.cursor === null
          ? await tx.digest.findMany({
              where: {
                ...subject,
                cadence: 'ON_DEMAND',
                status: { in: [...UNREADABLE_ON_DEMAND_STATUSES] },
              },
              select: listSelect,
              orderBy: { createdAt: 'desc' },
              take: UNREADABLE_PAGE_SIZE,
            })
          : [];
      const items = serializeList(ready.slice(0, options.limit), options);
      return {
        items,
        inFlight: serializeList(inFlight, options),
        nextCursor:
          ready.length > options.limit
            ? (items.at(-1)?.externalId ?? null)
            : null,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function listUserDigestPage(
  userId: number,
  page: DigestArchivePageInput,
) {
  return listDigestArchivePage({ userId }, { includeCosts: true, ...page });
}

export async function listOrgDigestPage(
  userId: number,
  orgExternalId: string,
  page: DigestArchivePageInput,
) {
  const { organizationId, canViewCosts } = await requireOrgMembership(
    userId,
    orgExternalId,
  );
  return listDigestArchivePage(
    { organizationId },
    { includeCosts: canViewCosts, ...page },
  );
}

export async function listUserDigests(userId: number) {
  // A personal archive shows the viewer their own spend; there is no threshold
  // to clear against yourself.
  return listDigestArchive({ userId }, { includeCosts: true });
}

/** READY personal rows deliberately featured on one organization profile. */
export async function listFeaturedUserDigests(input: {
  userId: number;
  organizationId: number;
}): Promise<DigestArchiveItem[]> {
  const rows = await prisma.digest.findMany({
    where: {
      userId: input.userId,
      subjectType: 'USER',
      status: 'READY',
      profileFeatures: {
        some: {
          organizationId: input.organizationId,
          userId: input.userId,
        },
      },
    },
    select: listSelect,
    orderBy: [{ periodStart: 'desc' }, { createdAt: 'desc' }],
    take: READY_PAGE_SIZE,
  });
  return serializeList(rows, { includeCosts: false });
}

export async function getUserDigest(userId: number, digestExternalId: string) {
  const row = await prisma.digest.findFirst({
    where: {
      externalId: requireDigestUuid(digestExternalId),
      userId,
      status: 'READY',
    },
  });
  return serializeDigest(row);
}

interface OrgDigestAccess {
  organizationId: number;
  /** Whether the viewer clears the org's `usageStatsMinRole` threshold. */
  canViewCosts: boolean;
  /** Whether the viewer may manage sharing for this org's digests. */
  canEdit: boolean;
}

/**
 * Resolve org membership and the viewer's usage-visibility level.
 *
 * An org digest renders org-wide spend and a per-contributor table of name,
 * turns, and dollar cost. That is the same data the team usage dashboard gates
 * behind `OrganizationConfig.usageStatsMinRole` (default `ADMIN`), so gating
 * these reads on bare membership created a second, unguarded path to it: any
 * `MEMBER` could read every teammate's spend via the digest routes even in an
 * org that had deliberately restricted it.
 *
 * Membership alone still grants the digest — the narrative is for the whole
 * team — but the cost fields are projected out for viewers below the threshold.
 */
async function requireOrgMembership(
  userId: number,
  orgExternalId: string,
  options: { edit?: boolean } = {},
): Promise<OrgDigestAccess> {
  const membership = await prisma.organizationUser.findFirst({
    where: {
      userId,
      organization: {
        externalId: orgExternalId,
        deletedAt: null,
        personalOwnerUserId: null,
      },
    },
    select: { organizationId: true, role: true },
  });
  if (!membership || (options.edit === true && !canEditOrg(membership.role)))
    throw new DigestReadError(404, 'Digest not found');
  const minRole = await resolveUsageStatsMinRole(membership.organizationId);
  return {
    organizationId: membership.organizationId,
    canViewCosts: canViewUsageStats(membership.role, minRole),
    canEdit: canEditOrg(membership.role),
  };
}

export async function listOrgDigests(userId: number, orgExternalId: string) {
  // `canViewCosts` is honored here, not merely computed. The archive row renders
  // per-report credit cost, which converts directly to dollars at the published
  // rate — the same spend data `getOrgDigest` gates and that the stored
  // narrative body deliberately omits. Discarding it here reopened exactly the
  // unguarded path to teammate spend that `requireOrgMembership` documents.
  const { organizationId, canViewCosts } = await requireOrgMembership(
    userId,
    orgExternalId,
  );
  return listDigestArchive({ organizationId }, { includeCosts: canViewCosts });
}

export async function getOrgDigest(
  userId: number,
  orgExternalId: string,
  digestExternalId: string,
) {
  const { organizationId, canViewCosts, canEdit } = await requireOrgMembership(
    userId,
    orgExternalId,
  );
  const row = await prisma.digest.findFirst({
    where: {
      externalId: requireDigestUuid(digestExternalId),
      organizationId,
      status: 'READY',
    },
  });
  // The share slug is a bearer capability for the whole report, so it is
  // withheld from viewers who cannot manage sharing. Handing it to a bare
  // MEMBER — possibly the same viewer `usageStatsMinRole` just denied cost
  // data to — would let them route around the gate by opening the anonymous
  // share URL, or hand that URL to anyone.
  return serializeDigest(row, {
    includeCosts: canViewCosts,
    includeShareLink: canEdit,
  });
}

export async function loadSharedDigest(shareSlug: string) {
  // The `requireDigestUuid` guard matters most here: this is the anonymous,
  // unauthenticated route, so a malformed slug's P2023 surfaced as a 500 that
  // any crawler or scanner could produce at will.
  //
  // The subject-liveness predicates matter for the same reason. Organization
  // deletion is a SOFT delete, and deactivating a user does not touch their
  // digests, so without these an enabled share link outlives the account it
  // describes: every authenticated path filters `deletedAt: null`, and this one
  // — the only anonymous path — was strictly more permissive than its
  // authenticated twin. A share URL pasted into a channel would keep serving an
  // ex-customer's repo activity and headcount indefinitely.
  const row = await prisma.digest.findFirst({
    where: {
      shareSlug: requireDigestUuid(shareSlug),
      sharingEnabled: true,
      status: 'READY',
      OR: [
        { organization: { deletedAt: null } },
        { user: { status: 'ACTIVE' } },
      ],
    },
  });
  // Anonymous surface: never forward the raw rollup, and never the per-person
  // cost breakdown. See `narrowShareMetrics`.
  return serializeDigest(row, { includeCosts: false, share: true });
}

async function mutateUserDigestShare(
  userId: number,
  digestExternalId: string,
  data: { sharingEnabled?: boolean; shareSlug?: string },
  conditions?: { sharingEnabled?: boolean; shareSlug?: string },
) {
  const changed = await prisma.digest.updateMany({
    where: {
      externalId: requireDigestUuid(digestExternalId),
      userId,
      status: 'READY',
      ...conditions,
    },
    data,
  });
  if (changed.count === 0) {
    // A conditional mutation may lose a race because another call has
    // already established the requested postcondition. Return the current
    // owner-visible state instead of replaying a fresh random slug or
    // misreporting a successful concurrent update as not found. The read also
    // keeps a missing or non-owned digest opaque.
    if (conditions !== undefined) {
      return getUserDigest(userId, digestExternalId);
    }
    throw new DigestReadError(404, 'Digest not found');
  }
  return getUserDigest(userId, digestExternalId);
}

/**
 * Turning sharing OFF also rotates the slug.
 *
 * Writing only `sharingEnabled` blocks access correctly while it is off, but
 * re-enabling later re-arms every URL ever distributed — including the ones
 * the owner disabled sharing specifically to kill. Rotating on the way out
 * makes "stop sharing" mean what a user reads it to mean; the rotation
 * primitive already existed here but was never chained into disable.
 */
export function setUserDigestSharing(
  userId: number,
  digestExternalId: string,
  sharingEnabled: boolean,
) {
  return mutateUserDigestShare(
    userId,
    digestExternalId,
    {
      sharingEnabled,
      ...(sharingEnabled ? {} : { shareSlug: randomUUID() }),
    },
    sharingEnabled ? undefined : { sharingEnabled: true },
  );
}

export function rotateUserDigestShareSlug(
  userId: number,
  digestExternalId: string,
  expectedShareSlug?: string,
) {
  return mutateUserDigestShare(
    userId,
    digestExternalId,
    {
      shareSlug: randomUUID(),
    },
    expectedShareSlug === undefined
      ? undefined
      : { shareSlug: requireDigestUuid(expectedShareSlug) },
  );
}

async function mutateOrgDigestShare(
  userId: number,
  orgExternalId: string,
  digestExternalId: string,
  data: { sharingEnabled?: boolean; shareSlug?: string },
  conditions?: { sharingEnabled?: boolean; shareSlug?: string },
) {
  const { organizationId } = await requireOrgMembership(userId, orgExternalId, {
    edit: true,
  });
  const changed = await prisma.digest.updateMany({
    where: {
      externalId: requireDigestUuid(digestExternalId),
      organizationId,
      status: 'READY',
      ...conditions,
    },
    data,
  });
  if (changed.count === 0) {
    // As in the personal path, a lost compare-and-set is a successful replay
    // only if the same explicitly authorized org reader can still load the
    // current digest state.
    if (conditions !== undefined) {
      return getOrgDigest(userId, orgExternalId, digestExternalId);
    }
    throw new DigestReadError(404, 'Digest not found');
  }
  return getOrgDigest(userId, orgExternalId, digestExternalId);
}

/** Rotates on disable for the same reason as `setUserDigestSharing`. */
export function setOrgDigestSharing(
  userId: number,
  orgExternalId: string,
  digestExternalId: string,
  sharingEnabled: boolean,
) {
  return mutateOrgDigestShare(
    userId,
    orgExternalId,
    digestExternalId,
    {
      sharingEnabled,
      ...(sharingEnabled ? {} : { shareSlug: randomUUID() }),
    },
    sharingEnabled ? undefined : { sharingEnabled: true },
  );
}

export function rotateOrgDigestShareSlug(
  userId: number,
  orgExternalId: string,
  digestExternalId: string,
  expectedShareSlug?: string,
) {
  return mutateOrgDigestShare(
    userId,
    orgExternalId,
    digestExternalId,
    {
      shareSlug: randomUUID(),
    },
    expectedShareSlug === undefined
      ? undefined
      : { shareSlug: requireDigestUuid(expectedShareSlug) },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Project `Digest.metrics` down to exactly what the report renders.
 *
 * The stored rollup carries far more than the UI shows: merged-PR titles and
 * `repoId`s, and per-contributor `userExternalId` / `userName` /
 * `totalCostUsd`. Forwarding the raw column meant the anonymous share page
 * serialized all of it into the RSC flight payload — readable with "view
 * source" by anyone holding the link — and that any org `MEMBER` received the
 * per-person cost breakdown regardless of `usageStatsMinRole`.
 *
 * `includeCosts` controls the spend fields; `share` additionally drops the
 * contributor list entirely, since an anonymous viewer has no business
 * enumerating team members even without costs. Counts are preserved so the
 * headline strip still renders.
 */
function projectMetrics(
  metrics: unknown,
  options: { includeCosts: boolean; share: boolean },
): Record<string, unknown> | null {
  if (!isRecord(metrics)) return null;
  const turnTotals = isRecord(metrics.turnTotals) ? metrics.turnTotals : null;
  const previousPeriod = isRecord(metrics.previousPeriod)
    ? metrics.previousPeriod
    : null;
  const mergedPullRequests = Array.isArray(metrics.mergedPullRequests)
    ? metrics.mergedPullRequests
    : [];
  const contributors = Array.isArray(metrics.contributors)
    ? metrics.contributors
    : [];

  const projected: Record<string, unknown> = {
    turnTotals: {
      turnCount: readNumber(turnTotals?.turnCount),
      ...(options.includeCosts
        ? { totalCostUsd: readNumber(turnTotals?.totalCostUsd) }
        : {}),
    },
    worktreeCount: readNumber(metrics.worktreeCount),
    planCount: readNumber(metrics.planCount),
    // Rows written before the exact count existed fall back to the retained
    // detail-array length. New rows use the uncapped count for an honest trend.
    mergedPullRequestCount:
      readNumber(metrics.mergedPullRequestCount) ?? mergedPullRequests.length,
    previousPeriod:
      previousPeriod === null
        ? null
        : {
            turnCount: readNumber(previousPeriod.turnCount),
            worktreeCount: readNumber(previousPeriod.worktreeCount),
            planCount: readNumber(previousPeriod.planCount),
            mergedPullRequestCount: readNumber(
              previousPeriod.mergedPullRequestCount,
            ),
            contributorCount: readNumber(previousPeriod.contributorCount),
            ...(options.includeCosts
              ? {
                  totalCostUsd: readNumber(previousPeriod.totalCostUsd),
                }
              : {}),
          },
    // Length is all the report reads, so titles and repo ids are dropped from
    // this STRUCTURED payload. That is not a promise about the whole response:
    // `bodyMarkdown` is prose generated from the same rollup and may name work
    // product, including validated owner/repo#PR labels. Sharing a digest is an
    // explicit choice to share that report; the structured redaction prevents
    // clients from reconstructing the underlying PR inventory, not from seeing
    // the representative work cited in its prose. What is genuinely withheld
    // from every unprivileged reader is spend and per-person attribution, which
    // `digest-narrative.ts` also keeps out of the prompt so the two layers
    // cannot contradict each other.
    mergedPullRequests: mergedPullRequests.map(() => ({})),
  };

  // The per-contributor breakdown IS the usage-stats data: who did how much,
  // and what it cost. A viewer who fails the threshold gets the headcount only,
  // never identities — per-member turn counts are part of what
  // `usageStatsMinRole` gates, so withholding only the dollar figure would
  // still hand over the leaderboard. Anonymous share viewers get the same.
  if (options.share || !options.includeCosts) {
    projected.contributors = contributors.map(() => ({}));
    return projected;
  }

  projected.contributors = contributors.flatMap((value) => {
    if (!isRecord(value)) return [];
    return [
      {
        userExternalId: value.userExternalId,
        userName: value.userName,
        turnCount: readNumber(value.turnCount),
        totalCostUsd: readNumber(value.totalCostUsd),
        impactScore: readNumber(value.impactScore),
      },
    ];
  });
  return projected;
}

function serializeDigest(
  row: Awaited<ReturnType<typeof prisma.digest.findFirst>>,
  options: {
    includeCosts?: boolean;
    share?: boolean;
    /**
     * Whether to expose `shareSlug`/`sharePath`. Defaults to true, which is
     * right for a single-owner user digest and for the anonymous share view
     * (that viewer already holds the slug). Org reads pass the viewer's
     * `canEditOrg` result so a bare MEMBER is not handed the capability URL.
     */
    includeShareLink?: boolean;
    /**
     * Whether to expose `sharingEnabled`. Defaults to true. Only the
     * featured-profile read passes false — see the field's note below.
     */
    includeSharingState?: boolean;
  } = {},
) {
  if (!row) throw new DigestReadError(404, 'Digest not found');
  const subjectId = row.userId ?? row.organizationId;
  if (!subjectId) throw new DigestReadError(404, 'Digest not found');
  const bodyMarkdown =
    row.variant === 'NUDGE'
      ? null
      : row.encryptedBody && row.keyVersion
        ? decryptDigestBody(
            row.encryptedBody,
            row.keyVersion,
            row.externalId,
            row.subjectType,
            subjectId,
          )
        : null;
  if (row.variant === 'FULL' && bodyMarkdown === null)
    throw new DigestReadError(404, 'Digest not found');
  return {
    externalId: row.externalId,
    subjectType: row.subjectType,
    cadence: row.cadence,
    periodStart: row.periodStart.toISOString(),
    periodEnd: row.periodEnd.toISOString(),
    headline: row.headline,
    executiveSummaryMarkdown: row.executiveSummaryMarkdown,
    bodyMarkdown,
    metrics: projectMetrics(row.metrics, {
      // User digests are single-subject: the "cost" is the owner's own spend,
      // so there is no cross-member disclosure to gate. Org digests default
      // closed and are opened only by an explicit usageStatsMinRole check.
      includeCosts:
        options.includeCosts ?? (row.subjectType === 'USER' && !options.share),
      share: options.share ?? false,
    }),
    variant: row.variant,
    // Withheld only where the viewer has no relationship to the owner's
    // sharing posture at all — i.e. the featured-profile read.
    //
    // Deliberately NOT tied to `includeShareLink`: an org member who cannot
    // manage sharing is still shown whether the ORG's own digest is shared
    // (they just don't get the capability slug), and that is existing, tested
    // behavior. What this guards is the personal digest surfaced on a member
    // profile, where `sharingEnabled` would tell every non-owner member of the
    // org whether the OWNER has an anonymous link live — a fact about the
    // owner's posture that has nothing to do with the report they were
    // featured.
    ...(options.includeSharingState === false
      ? {}
      : { sharingEnabled: row.sharingEnabled }),
    ...(options.includeShareLink === false
      ? {}
      : {
          shareSlug: row.shareSlug,
          sharePath: digestSharePath(row.shareSlug),
        }),
  };
}

/**
 * Profile detail is an authenticated share surface: retain narrative, but
 * withhold costs, contributor identities, raw metrics, the capability URL, and
 * the owner's sharing state.
 *
 * The result is rebuilt field by field rather than returned straight from
 * `serializeDigest`. The options above already withhold the right things, but
 * a returned value that is not a fresh object literal gets no excess-property
 * checking from TypeScript — so dropping `includeSharingState: false` would
 * compile cleanly and silently put `sharingEnabled` back on the wire, with
 * only a unit test standing between that and a disclosure. Listing the fields
 * explicitly makes `DigestReportData` structurally enforce the projection:
 * anything not named here cannot reach a non-owner, whatever the options do.
 */
export function serializeFeaturedDigest(
  row: Awaited<ReturnType<typeof prisma.digest.findFirst>>,
): DigestReportData {
  const projected = serializeDigest(row, {
    includeCosts: false,
    share: true,
    includeShareLink: false,
    includeSharingState: false,
  });
  return {
    externalId: projected.externalId,
    subjectType: projected.subjectType,
    cadence: projected.cadence,
    periodStart: projected.periodStart,
    periodEnd: projected.periodEnd,
    headline: projected.headline,
    executiveSummaryMarkdown: projected.executiveSummaryMarkdown,
    bodyMarkdown: projected.bodyMarkdown,
    metrics: projected.metrics,
    variant: projected.variant,
  };
}
