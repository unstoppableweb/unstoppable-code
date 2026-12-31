import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type DigestCadence,
  type DigestSubjectType,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  isWriteConflict,
  runSerializableWrite,
} from '@/lib/prisma-serializable';
import { loggerFor } from '@/lib/logger';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import {
  publishDigestRecords,
  type DigestPublishRecord,
} from './digest-enqueue-service';
import { digestUsageRequestId } from './digest-billing';
import { publishDigestJob } from './digest-job-publisher-composition';
import { dueCadences, previousDigestPeriod } from './periods';
import {
  NARRATIVE_FALLBACK_TAG,
  digestClaimLeaseMs,
  digestMaxAttempts,
} from './config';

interface CandidateRow {
  subject_type: DigestSubjectType;
  subject_id: number;
  subject_external_id: string;
  covered_through: Date | null;
}

type ScheduledDigestCadence = Exclude<DigestCadence, 'ON_DEMAND'>;

interface AnchorGroupRow {
  cadence: 'WEEKLY' | 'MONTHLY';
  anchor: number;
}

interface DigestFanoutGroup {
  cadence: ScheduledDigestCadence;
  anchor: number | null;
  anchors: { weeklyAnchorDay: number; monthlyAnchorDay: number };
}

export interface DigestFanoutOptions {
  batchSize?: number;
  budgetMs?: number;
  now?: Date;
  reconcileOlderThanMs?: number;
  publishConcurrency?: number;
}

export interface DigestFanoutResult {
  processed: number;
  published: number;
  reconciled: number;
  hasMore: boolean;
}

const RECONCILE_LIMIT = 200;

const logger = loggerFor('digests/fanout');

export async function terminalizeExhaustedDigestClaims(
  staleBefore: Date,
  maxAttempts: number,
): Promise<number> {
  const exhaustedWhere = {
    status: 'GENERATING',
    attempts: { gte: maxAttempts },
    generationClaimedAt: { lt: staleBefore },
  } as const;
  const billedButExhausted = await prisma.digest.findMany({
    where: { ...exhaustedWhere, billedCredits: { not: null } },
    select: { externalId: true, attempts: true, billedCredits: true },
    take: 100,
  });
  for (const row of billedButExhausted) {
    logger.error(
      'digest failed after it was billed; report was never delivered',
      {
        digestExternalId: row.externalId,
        attempt: row.attempts,
        usageRequestId: digestUsageRequestId(row.externalId, row.attempts),
        billedCredits: row.billedCredits?.toString(),
        source: 'abandoned-claim-sweep',
      },
    );
  }
  const generation = await prisma.digest.updateMany({
    where: exhaustedWhere,
    data: {
      status: 'FAILED',
      generationClaimedAt: null,
      claimToken: null,
      lastError: 'Generation abandoned with the attempt budget exhausted',
    },
  });
  const abandonedDelivery = {
    status: 'READY',
    emailedAt: null,
    emailAttempts: { gte: maxAttempts },
    emailClaimedAt: { lt: staleBefore },
  } as const;
  const deliveryWithoutFallback = await prisma.digest.updateMany({
    where: {
      ...abandonedDelivery,
      OR: [
        { lastError: null },
        { NOT: { lastError: { startsWith: NARRATIVE_FALLBACK_TAG } } },
      ],
    },
    data: {
      emailClaimedAt: null,
      claimToken: null,
      lastError: 'Delivery abandoned with the attempt budget exhausted',
    },
  });
  const deliveryWithFallback = await prisma.digest.updateMany({
    where: {
      ...abandonedDelivery,
      lastError: { startsWith: NARRATIVE_FALLBACK_TAG },
    },
    data: { emailClaimedAt: null, claimToken: null },
  });
  return (
    (generation?.count ?? 0) +
    (deliveryWithoutFallback?.count ?? 0) +
    (deliveryWithFallback?.count ?? 0)
  );
}

export async function reconcileStrandedDigests(
  now: Date,
  olderThanMs: number,
  deadline: number,
  explicitRequeueGraceMs = 30_000,
  limit = RECONCILE_LIMIT,
): Promise<number> {
  const cutoff = new Date(now.getTime() - olderThanMs);
  const explicitRequeueCutoff = new Date(
    now.getTime() - explicitRequeueGraceMs,
  );
  const broadCutoff = new Date(
    now.getTime() - Math.min(olderThanMs, explicitRequeueGraceMs),
  );
  const staleBefore = new Date(now.getTime() - digestClaimLeaseMs());
  const maxAttempts = digestMaxAttempts();
  const stranded = await prisma.digest.findMany({
    where: {
      createdAt: { lt: broadCutoff },
      OR: [
        { status: 'PENDING', enqueuedAt: null, createdAt: { lt: cutoff } },
        { requeueRequestedAt: { lt: explicitRequeueCutoff } },
        {
          status: 'GENERATING',
          attempts: { lt: maxAttempts },
          generationClaimedAt: { lt: staleBefore },
          OR: [{ enqueuedAt: null }, { enqueuedAt: { lt: staleBefore } }],
        },
        {
          status: 'READY',
          emailedAt: null,
          emailAttempts: { lt: maxAttempts },
          OR: [
            {
              emailClaimedAt: null,
              OR: [{ enqueuedAt: null }, { enqueuedAt: { lt: cutoff } }],
              updatedAt: { lt: cutoff },
            },
            {
              emailClaimedAt: { lt: staleBefore },
              OR: [{ enqueuedAt: null }, { enqueuedAt: { lt: staleBefore } }],
            },
          ],
        },
      ],
    },
    select: {
      id: true,
      externalId: true,
      subjectType: true,
      cadence: true,
      periodStart: true,
      periodEnd: true,
      requeueRequestedAt: true,
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  let republished = 0;
  for (const digest of stranded) {
    if (Date.now() >= deadline) break;
    const result = await publishDigestJob({
      schemaVersion: 1,
      digestExternalId: digest.externalId,
      subjectType: digest.subjectType,
      cadence: digest.cadence,
      periodStart: digest.periodStart.toISOString(),
      periodEnd: digest.periodEnd.toISOString(),
    });
    if (result.status !== 'published') break;
    await prisma.digest.updateMany({
      where: { id: digest.id, requeueRequestedAt: digest.requeueRequestedAt },
      data: { enqueuedAt: now, requeueRequestedAt: null },
    });
    republished += 1;
  }
  return republished;
}

async function candidates(
  group: DigestFanoutGroup,
  period: { start: Date; end: Date },
  limit: number,
): Promise<CandidateRow[]> {
  const preferenceColumn = Prisma.raw(group.cadence.toLowerCase());
  const anchorPredicate =
    group.cadence === 'WEEKLY'
      ? Prisma.sql`AND dp.weekly_anchor_day = ${group.anchor}`
      : group.cadence === 'MONTHLY'
        ? Prisma.sql`AND dp.monthly_anchor_day = ${group.anchor}`
        : Prisma.sql`AND true`;
  const userCoveredThrough = Prisma.sql`(
    SELECT MAX(d.period_end) FROM digests d
    WHERE d.user_id = u.id AND d.cadence = ${group.cadence}::"DigestCadence"
      AND d.period_start < ${period.end}
      AND d.period_end   > ${period.start}
  )`;
  const orgCoveredThrough = Prisma.sql`(
    SELECT MAX(d.period_end) FROM digests d
    WHERE d.organization_id = o.id AND d.cadence = ${group.cadence}::"DigestCadence"
      AND d.period_start < ${period.end}
      AND d.period_end   > ${period.start}
  )`;
  return prisma.$queryRaw<CandidateRow[]>(Prisma.sql`
    SELECT subject_type, subject_id, subject_external_id, covered_through FROM (
      SELECT 'USER'::"DigestSubjectType" AS subject_type, u.id AS subject_id, u.external_id AS subject_external_id,
        ${userCoveredThrough} AS covered_through
      FROM users u
      JOIN digest_preferences dp ON dp.user_id = u.id
      WHERE u.status = 'ACTIVE' AND u.is_service_account = false AND u.is_anonymous = false
        AND dp.${preferenceColumn} = true
        ${anchorPredicate}
      UNION ALL
      SELECT 'ORGANIZATION'::"DigestSubjectType", o.id, o.external_id,
        ${orgCoveredThrough} AS covered_through
      FROM organizations o
      JOIN digest_preferences dp ON dp.organization_id = o.id
      WHERE o.deleted_at IS NULL AND o.personal_owner_user_id IS NULL AND dp.${preferenceColumn} = true
        ${anchorPredicate}
    ) eligible
    WHERE covered_through IS NULL OR covered_through < ${period.end}
    ORDER BY subject_type, subject_id
    LIMIT ${limit}`);
}

interface PendingDigestInsert {
  externalId: string;
  subjectType: DigestSubjectType;
  userId?: number;
  organizationId?: number;
  cadence: ScheduledDigestCadence;
  periodStart: Date;
  periodEnd: Date;
}

async function insertTransitionalDigest(
  candidate: PendingDigestInsert,
  period: { start: Date; end: Date },
): Promise<boolean> {
  const subjectFilter =
    candidate.userId === undefined
      ? { organizationId: candidate.organizationId }
      : { userId: candidate.userId };
  try {
    return await runSerializableWrite(async (tx) => {
      const overlapping = await tx.digest.findFirst({
        where: {
          ...subjectFilter,
          cadence: candidate.cadence,
          periodStart: { lt: period.end },
          periodEnd: { gt: candidate.periodStart },
        },
        select: { id: true },
      });
      if (overlapping !== null) return false;
      await tx.digest.create({
        data: {
          externalId: candidate.externalId,
          subjectType: candidate.subjectType,
          ...subjectFilter,
          cadence: candidate.cadence,
          periodStart: candidate.periodStart,
          periodEnd: candidate.periodEnd,
        },
        select: { id: true },
      });
      return true;
    });
  } catch (error) {
    if (!isWriteConflict(error)) throw error;
  }
  logger.warn(
    'Anchor-transition digest insert exhausted its serialization retries; the span will be re-derived on the next fan-out run',
    {
      cadence: candidate.cadence,
      periodStart: candidate.periodStart.toISOString(),
      periodEnd: candidate.periodEnd.toISOString(),
    },
  );
  return false;
}

async function fanoutGroups(): Promise<DigestFanoutGroup[]> {
  const rows = await prisma.$queryRaw<AnchorGroupRow[]>(Prisma.sql`
    SELECT 'WEEKLY'::text AS cadence, weekly_anchor_day AS anchor
    FROM digest_preferences
    WHERE weekly = true
    UNION
    SELECT 'MONTHLY'::text AS cadence, monthly_anchor_day AS anchor
    FROM digest_preferences
    WHERE monthly = true
  `);
  const weekly = new Set<number>([1]);
  const monthly = new Set<number>([1]);
  for (const row of rows) {
    if (row.cadence === 'WEEKLY' && row.anchor >= 1 && row.anchor <= 7) {
      weekly.add(row.anchor);
    } else if (
      row.cadence === 'MONTHLY' &&
      row.anchor >= 1 &&
      row.anchor <= 31
    ) {
      monthly.add(row.anchor);
    }
  }
  return [
    {
      cadence: 'DAILY',
      anchor: null,
      anchors: { weeklyAnchorDay: 1, monthlyAnchorDay: 1 },
    },
    ...[...weekly]
      .sort((left, right) => left - right)
      .map((anchor) => ({
        cadence: 'WEEKLY' as const,
        anchor,
        anchors: { weeklyAnchorDay: anchor, monthlyAnchorDay: 1 },
      })),
    ...[...monthly]
      .sort((left, right) => left - right)
      .map((anchor) => ({
        cadence: 'MONTHLY' as const,
        anchor,
        anchors: { weeklyAnchorDay: 1, monthlyAnchorDay: anchor },
      })),
  ];
}

export async function runDigestFanout(
  options: DigestFanoutOptions = {},
): Promise<DigestFanoutResult> {
  if (!(await isDigestsEnabled('digest-fanout')))
    return { processed: 0, published: 0, reconciled: 0, hasMore: false };
  const now = options.now ?? new Date();
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 500, 500));
  const deadline =
    Date.now() +
    Math.max(1_000, Math.min(options.budgetMs ?? 240_000, 270_000));
  const { runDigestRecovery } = await import('./digest-recovery-service');
  const recovery = await runDigestRecovery({
    now,
    pendingGraceMs: options.reconcileOlderThanMs ?? digestClaimLeaseMs(),
    budgetMs: Math.max(1, deadline - Date.now()),
  });
  const reconciled = recovery.republished;
  let processed = 0;
  let published = 0;
  const cadences = dueCadences();
  const groups = (await fanoutGroups()).filter((group) =>
    cadences.includes(group.cadence),
  );
  const groupKey = (group: DigestFanoutGroup): string =>
    `${group.cadence}:${group.anchor ?? ''}`;

  const isDefaultAnchorGroup = (group: DigestFanoutGroup): boolean =>
    group.anchor === null || group.anchor === 1;

  const DEFAULT_GROUP_WEIGHT = 8;
  const totalWeight = groups.reduce(
    (sum, group) =>
      sum + (isDefaultAnchorGroup(group) ? DEFAULT_GROUP_WEIGHT : 1),
    0,
  );
  const firstPassShare = (group: DigestFanoutGroup): number =>
    Math.max(
      1,
      Math.floor(
        (batchSize * (isDefaultAnchorGroup(group) ? DEFAULT_GROUP_WEIGHT : 1)) /
          totalWeight,
      ),
    );
  const groupHasMore = new Map<string, boolean>();

  const processGroupPage = async (
    group: DigestFanoutGroup,
    requested: number,
  ): Promise<number> => {
    if (requested <= 0 || Date.now() >= deadline) return 0;
    const period = previousDigestPeriod(group.cadence, now, group.anchors);
    const rows = await candidates(group, period, requested);
    groupHasMore.set(groupKey(group), rows.length === requested);
    const candidatesToCreate = rows.map((row) => {
      const coveredThrough = row.covered_through ?? null;
      return {
        externalId: randomUUID(),
        subjectType: row.subject_type,
        ...(row.subject_type === 'USER'
          ? { userId: row.subject_id }
          : { organizationId: row.subject_id }),
        cadence: group.cadence,
        periodStart:
          coveredThrough !== null && coveredThrough > period.start
            ? coveredThrough
            : period.start,
        periodEnd: period.end,
      };
    });
    const canonical = candidatesToCreate.filter(
      (candidate) => candidate.periodStart.getTime() === period.start.getTime(),
    );
    const transitional = candidatesToCreate.filter(
      (candidate) => candidate.periodStart.getTime() !== period.start.getTime(),
    );
    if (canonical.length > 0) {
      await prisma.digest.createMany({
        data: canonical,
        skipDuplicates: true,
      });
    }
    const insertedExternalIds = canonical.map(
      (candidate) => candidate.externalId,
    );
    for (const candidate of transitional) {
      if (Date.now() >= deadline) break;
      if (await insertTransitionalDigest(candidate, period)) {
        insertedExternalIds.push(candidate.externalId);
      }
    }
    const inserted: DigestPublishRecord[] =
      insertedExternalIds.length === 0
        ? []
        : await prisma.digest.findMany({
            where: { externalId: { in: insertedExternalIds } },
            select: {
              id: true,
              externalId: true,
              subjectType: true,
              cadence: true,
              periodStart: true,
              periodEnd: true,
            },
          });
    const publishedCount = await publishDigestRecords(inserted, {
      enqueuedAt: now,
      concurrency: options.publishConcurrency,
      deadline,
    });
    processed += inserted.length;
    published += publishedCount;
    return inserted.length;
  };

  for (const group of groups) {
    if (processed >= batchSize || Date.now() >= deadline) break;
    await processGroupPage(
      group,
      Math.min(firstPassShare(group), batchSize - processed),
    );
  }

  for (const group of groups) {
    const key = groupKey(group);
    if (!groupHasMore.has(key)) groupHasMore.set(key, true);
  }

  let backlogged = groups.filter(
    (group) => groupHasMore.get(groupKey(group)) === true,
  );
  while (
    processed < batchSize &&
    backlogged.length > 0 &&
    Date.now() < deadline
  ) {
    const processedBeforeRound = processed;
    const share = Math.max(
      1,
      Math.floor((batchSize - processed) / backlogged.length),
    );
    for (const group of backlogged) {
      if (processed >= batchSize || Date.now() >= deadline) break;
      await processGroupPage(group, Math.min(share, batchSize - processed));
    }
    backlogged = backlogged.filter(
      (group) => groupHasMore.get(groupKey(group)) === true,
    );
    if (processed === processedBeforeRound) break;
  }
  return {
    processed,
    published,
    reconciled,
    hasMore:
      Date.now() >= deadline ||
      backlogged.length > 0 ||
      processed >= batchSize ||
      reconciled >= RECONCILE_LIMIT,
  };
}
