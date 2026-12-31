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
    billedCredits: options.includeCosts
      ? (row.billedCredits?.toNumber() ?? null)
      : null,
  }));
}

const UNREADABLE_ON_DEMAND_STATUSES = [
  'PENDING',
  'GENERATING',
  'SKIPPED_EMPTY',
  'FAILED',
] as const;

const READY_PAGE_SIZE = 100;

const UNREADABLE_PAGE_SIZE = 20;

interface DigestArchiveQuery {
  userId?: number;
  organizationId?: number;
}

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
  cursor: string | null;
  limit: number;
}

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
  return listDigestArchive({ userId }, { includeCosts: true });
}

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
  canViewCosts: boolean;
  canEdit: boolean;
}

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
  return serializeDigest(row, {
    includeCosts: canViewCosts,
    includeShareLink: canEdit,
  });
}

export async function loadSharedDigest(shareSlug: string) {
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
    if (conditions !== undefined) {
      return getUserDigest(userId, digestExternalId);
    }
    throw new DigestReadError(404, 'Digest not found');
  }
  return getUserDigest(userId, digestExternalId);
}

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
    if (conditions !== undefined) {
      return getOrgDigest(userId, orgExternalId, digestExternalId);
    }
    throw new DigestReadError(404, 'Digest not found');
  }
  return getOrgDigest(userId, orgExternalId, digestExternalId);
}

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
    mergedPullRequests: mergedPullRequests.map(() => ({})),
  };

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
    includeShareLink?: boolean;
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
      includeCosts:
        options.includeCosts ?? (row.subjectType === 'USER' && !options.share),
      share: options.share ?? false,
    }),
    variant: row.variant,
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
