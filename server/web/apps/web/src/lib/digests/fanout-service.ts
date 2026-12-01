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
  /**
   * The latest `period_end` among this subject's existing digests for this
   * cadence that OVERLAP the candidate period, or null when none overlap.
   *
   * This is what makes an anchor change lossless. Suppressing the whole
   * candidate on any overlap permanently dropped the days between the old
   * anchor's last period and the new anchor's first non-overlapping one — a
   * Monday→Friday weekly switch silently lost ~5 days, a 1st→31st monthly
   * switch nearly a month, with no later run able to recover them (fan-out only
   * ever considers the most recent closed period). Carrying the covered-through
   * boundary lets the first post-change run emit a shorter TRANSITIONAL period
   * `[covered_through, candidate.end)` that bridges the gap exactly.
   */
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
  /** Minimum age before a `PENDING` row is treated as stranded. */
  reconcileOlderThanMs?: number;
  /** Bounded Pub/Sub publish concurrency. Primarily exposed for deterministic tests. */
  publishConcurrency?: number;
}

export interface DigestFanoutResult {
  processed: number;
  published: number;
  /** Stranded PENDING rows re-published by the reconciliation sweep. */
  reconciled: number;
  hasMore: boolean;
}

/** Bound on how many stranded rows one fan-out run republishes. */
const RECONCILE_LIMIT = 200;

const logger = loggerFor('digests/fanout');

/**
 * Re-publish jobs for `PENDING` rows that were committed but never enqueued.
 *
 * Rows are committed before their jobs are published, so a publisher that
 * throws — or a pod terminated between the `createMany` and the `publish` —
 * leaves rows that no later fan-out can recover: the candidate query's overlap
 * guard sees the subject already covered for that period and skips it forever.
 * In-process cleanup handles the throw; only a sweep can handle the process
 * dying.
 *
 * The `enqueuedAt: null` predicate is what makes this safe to run repeatedly: a
 * row whose job WAS published carries the stamp, so a merely backlogged worker
 * never causes a republish. Matching on age alone would have re-sent every
 * in-flight job on every drain iteration — up to `maxIterations: 100` per cron
 * run — turning a slow worker into a duplicate storm.
 *
 * `olderThanMs` additionally keeps the sweep clear of rows a concurrent fan-out
 * is publishing right now.
 */
/**
 * Resolve stale claims whose retry budget is already spent.
 *
 * Such a row is unreachable by every other path: `claimDigest` refuses it on
 * the budget, and every mutation in `digest-service` is fenced on a claim token
 * no worker can obtain. Left alone it would sit in `GENERATING`/`READY` with an
 * expired lease forever. Terminalizing it is what makes it safe for
 * `reconcileStrandedPending`'s arms to carry a budget guard — otherwise those
 * rows would simply become invisible instead of resolved. `runDigestFanout`
 * therefore calls this immediately before the sweep, and outside the
 * `digest-generate` gate, since it publishes nothing.
 *
 * `GENERATING` has no content to preserve, so it exhausts to `FAILED`. A
 * `READY` row keeps its status and content — the never-destroy-a-readable-
 * digest invariant — and only sheds the stale claim metadata.
 */
export async function terminalizeExhaustedDigestClaims(
  staleBefore: Date,
  maxAttempts: number,
): Promise<number> {
  const exhaustedWhere = {
    status: 'GENERATING',
    attempts: { gte: maxAttempts },
    generationClaimedAt: { lt: staleBefore },
  } as const;
  // Surface the money before the status write erases the only way to find it.
  //
  // `digest-service` commits `billed_credits` (and clears `billing_pending`)
  // BEFORE it encrypts the body and writes READY. A worker killed in that gap
  // leaves a GENERATING row that was really debited, and this sweep — which has
  // no billing predicate, by design, because its job is stale claims — then
  // terminalizes it to FAILED. The result is a charge with no delivered report
  // that matches NEITHER operator query: the reconcile set is
  // `READY AND billing_pending IS NOT NULL`, and the unbilled-work ceiling
  // requires `billed_credits IS NULL`. Reading first costs one bounded query
  // per sweep and is the only chance to name these rows; `docs/digests.md`
  // carries the companion catch-up query for ones that predate this log.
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
  // Split in two so the abandonment message cannot overwrite a
  // `[narrative-fallback]` notice. This is the one write that settles a READY
  // row from outside `digest-service`, and `updateMany` cannot concatenate, so
  // the partition is how it composes. Reachable whenever a worker is killed
  // hard mid-delivery with the email budget exhausted — the catch that would
  // otherwise null `emailClaimedAt` never runs — which at
  // `DIGEST_MAX_ATTEMPTS = 1` takes a single SIGKILL.
  //
  // The tagged rows keep their notice and lose nothing: abandonment is still
  // derivable from `emailAttempts >= maxAttempts` with a null `emailedAt`,
  // whereas the degradation is derivable from nothing else. The notice wins
  // the column.
  const abandonedDelivery = {
    status: 'READY',
    emailedAt: null,
    emailAttempts: { gte: maxAttempts },
    emailClaimedAt: { lt: staleBefore },
  } as const;
  const deliveryWithoutFallback = await prisma.digest.updateMany({
    where: {
      ...abandonedDelivery,
      // `NOT (last_error LIKE …)` is NULL for a NULL column and would exclude
      // the rows that most need the message, so name the null case explicitly.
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
  // Derived from the LEASE, not from the sweep window. They coincide by default
  // (`reconcileOlderThanMs ?? digestClaimLeaseMs()`), but they answer different
  // questions — "old enough to sweep" vs "lease expired" — and
  // `reconcileOlderThanMs` is caller-tunable. Aliasing them meant shortening
  // the sweep window would also move the threshold for the *destructive*
  // GENERATING -> FAILED write onto claims `claimDigest` still considers live.
  // A republish is recoverable; a FAILED write is not.
  const staleBefore = new Date(now.getTime() - digestClaimLeaseMs());
  const maxAttempts = digestMaxAttempts();
  const stranded = await prisma.digest.findMany({
    where: {
      createdAt: { lt: broadCutoff },
      OR: [
        // Committed but never enqueued: the publisher threw, or the process
        // died between the insert and the publish.
        { status: 'PENDING', enqueuedAt: null, createdAt: { lt: cutoff } },
        // The consumer explicitly asked to be requeued (it acked while digest
        // generation was disabled). POSITIVE EVIDENCE, deliberately replacing
        // an earlier age-based arm: age could not distinguish a raced requeue
        // from a job merely waiting on a slow worker, so it re-amplified the
        // very backlog the `enqueuedAt` stamp exists to protect.
        //
        // The marker survives the race the age arm covered, because fan-out's
        // initial post-publish stamp writes `enqueuedAt` only.
        //
        // `lt: cutoff` debounces it. Without an age floor a still-disabled
        // worker re-marks a row as soon as the sweep republishes it, and since
        // the cron re-POSTs while `hasMore` is true (up to 100 iterations) the
        // same oldest page is selected over and over — amplifying 200 rows into
        // 20k publishes instead of making progress. This is an age gate on the
        // REQUEST, not on the stamp: it debounces positive evidence rather than
        // guessing at it.
        { requeueRequestedAt: { lt: explicitRequeueCutoff } },
        // A worker died or was drained mid-flight and its message was consumed.
        // `claimDigest` already treats an expired lease as reclaimable, so an
        // expired lease is evidence of a dead holder — but nothing republished
        // these rows, because the sweep only ever looked at PENDING. The
        // abandon-on-drain-timeout path makes this reachable: the nack is
        // redelivered inside the lease and cannot claim. It now returns `busy`
        // and is NACKed, but those retries can still reach the DLQ before the
        // lease expires, so minute recovery remains the authoritative backstop.
        //
        // The budget guard MUST mirror `claimDigest`'s. Matching on lease age
        // alone let the two predicates diverge permanently: a row abandoned on
        // its final attempt satisfies the sweep but can never be claimed, so it
        // was republished every iteration forever — and because the page is
        // `createdAt asc, take RECONCILE_LIMIT`, ~200 such rows would occupy it
        // permanently, pin `hasMore`, burn every cron iteration, and starve
        // every genuinely stranded newer row. `terminalizeExhaustedClaims`,
        // which `runDigestFanout` runs immediately before this sweep, clears
        // those rows out rather than leaving them unreachable.
        //
        // No `generationClaimedAt: null` disjunct is needed here, unlike the
        // READY arm below: `claimDigest` is the only writer of
        // `status: 'GENERATING'` and always sets `generationClaimedAt` in the
        // same atomic update, so GENERATING-with-a-null-lease is unreachable.
        {
          status: 'GENERATING',
          attempts: { lt: maxAttempts },
          generationClaimedAt: { lt: staleBefore },
          // Debounced on the republish stamp. Without a self-limiting term this
          // arm re-selects the same rows every drain iteration: republishing
          // writes `enqueuedAt = now`, but the arm never looked at it, so a full
          // page pins `hasMore`, the cron re-POSTs immediately, and 200
          // recoveries amplify toward 20k publishes while newer stranded rows
          // starve. Same failure the marker debounce closed.
          OR: [{ enqueuedAt: null }, { enqueuedAt: { lt: staleBefore } }],
        },
        // Same shape for a generated-but-undelivered digest. `emailAttempts`
        // bounds the SEND in claimDigest; it has to bound the PUBLISH here too,
        // or this arm never stops.
        //
        // The `emailClaimedAt: null` disjunct mirrors `claimDigest` exactly, and
        // it is load-bearing rather than defensive. `abandonActiveMessages()`
        // nacks a message but does NOT cancel the handler still running behind
        // it, so a worker can outlive its own delivery:
        //
        //   1. Worker A claims generation; the row is GENERATING on a fresh
        //      lease. A is abandoned at the drain deadline — nacked, but still
        //      running.
        //   2. The redelivery reaches a new pod, sees a fresh GENERATING lease,
        //      returns `busy`, and is NACKed. Repeated busy deliveries can
        //      still exhaust their Pub/Sub delivery budget.
        //   3. A, still running, writes READY and clears generationClaimedAt —
        //      but dies before `claimGeneratedDigestForEmail` sets a delivery
        //      claim.
        //
        // The row is now readable, unemailed, `emailClaimedAt: null`, and has no
        // message anywhere. Matching only a stale non-null timestamp left it
        // stranded forever.
        {
          status: 'READY',
          emailedAt: null,
          emailAttempts: { lt: maxAttempts },
          OR: [
            {
              emailClaimedAt: null,
              // `updatedAt` is the only existing marker for when generation
              // transitioned the row to READY. Give the generating handler one
              // recovery grace to acquire its email claim, then recover it on
              // the minute cadence instead of waiting out the 15-minute lease
              // that applies only to a non-null claim.
              OR: [{ enqueuedAt: null }, { enqueuedAt: { lt: cutoff } }],
              updatedAt: { lt: cutoff },
            },
            // Debounced on the republish stamp — see the GENERATING arm above.
            // A real delivery claim remains live for the full claim lease.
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
      // Read for the compare-and-set below.
      requeueRequestedAt: true,
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  let republished = 0;
  for (const digest of stranded) {
    // Budget-aware like the fan-out pages below. This loop runs BEFORE the
    // candidate query, so an unbounded sweep of up to RECONCILE_LIMIT rows
    // could spend the whole request budget before a single new digest was
    // considered. Rows left here stay PENDING and unstamped, which is the same
    // state the next sweep already recovers.
    if (Date.now() >= deadline) break;
    const result = await publishDigestJob({
      schemaVersion: 1,
      digestExternalId: digest.externalId,
      subjectType: digest.subjectType,
      cadence: digest.cadence,
      periodStart: digest.periodStart.toISOString(),
      periodEnd: digest.periodEnd.toISOString(),
    });
    // A still-unavailable publisher is not fatal here: the rows stay PENDING
    // with no stamp and the next run sweeps them again.
    if (result.status !== 'published') break;
    // Compare-and-set, NOT an unconditional clear.
    //
    // The marker's whole guarantee is that a post-publish stamp never destroys
    // a requeue request — but this update clears the marker too, so an
    // unconditional write reopened exactly the race the marker closed: the
    // worker can consume this republish, see generation still disabled, and
    // write a NEWER marker before this update lands. Clearing it then leaves
    // the row PENDING, stamped, unmarked, and with no live message — matched by
    // no sweep arm, i.e. permanently stranded.
    //
    // Matching on the value observed before publishing means a row re-marked in
    // that window simply misses the clear and is swept again next run.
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
  // Digests are opt-in: a subject is a candidate only when it has a
  // `digest_preferences` row with this cadence turned on, so a subject with no
  // row is never selected. An INNER JOIN states that directly and lets the
  // planner drive every group, including the default anchor, from
  // `digest_preferences` instead of scanning `users` and `organizations`.
  // `fanoutGroups` only yields anchors from stored rows (plus the seeded 1), so
  // the anchor columns below are never NULL.
  const anchorPredicate =
    group.cadence === 'WEEKLY'
      ? Prisma.sql`AND dp.weekly_anchor_day = ${group.anchor}`
      : group.cadence === 'MONTHLY'
        ? Prisma.sql`AND dp.monthly_anchor_day = ${group.anchor}`
        : Prisma.sql`AND true`;
  // Replaces a `NOT EXISTS` overlap guard. Selecting MAX(period_end) instead of
  // merely testing for existence is what lets the caller emit a transitional
  // period rather than dropping the candidate — see `CandidateRow.covered_through`.
  // Fully-covered subjects are still excluded, by the `< period.end` predicate
  // below rather than by the absence of an overlap.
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

/** Shape of one row `processGroupPage` is about to insert. */
interface PendingDigestInsert {
  externalId: string;
  subjectType: DigestSubjectType;
  userId?: number;
  organizationId?: number;
  cadence: ScheduledDigestCadence;
  periodStart: Date;
  periodEnd: Date;
}

/**
 * Insert one anchor-transition digest, re-checking the overlap atomically.
 *
 * Transitional rows are the one case the `(subject, cadence, period_start)`
 * unique key cannot arbitrate: their start is derived from the subject's
 * existing coverage, so two concurrent fan-outs can compute two different
 * starts for the same uncovered span and both inserts succeed. Serializable
 * isolation makes the overlap read a predicate the second transaction conflicts
 * on, so exactly one commits.
 *
 * Returns whether this call created the row. A serialization conflict means
 * another run covered the span, which is a no-op, not an error — the retries
 * exist so a conflict caused by an unrelated concurrent write still gets a
 * chance to insert. Fan-out is a background sweep: a span missed here is
 * re-derived on the next run, so exhausting the retries logs and moves on
 * rather than failing the whole page.
 */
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
      // Someone already covered this span (or part of it) since the
      // candidate query read. Re-deriving a still-shorter period here would
      // race the same way, so leave it for the next run.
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
  // Digests are opt-in: only active users and organizations with a
  // `digest_preferences` row that turns a cadence on are eligible (there are
  // no subscription tiers). Generation is metered against AI Credits, so the
  // existing insufficient-credits handling applies.
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 500, 500));
  const deadline =
    Date.now() +
    Math.max(1_000, Math.min(options.budgetMs ?? 240_000, 270_000));
  // Daily fan-out invokes the same bounded service as the minute CronJob. The
  // dynamic import avoids a static cycle: that service composes the exported
  // terminalization/republication primitives from this module.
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
  // Each cadence/anchor group first gets a bounded share of the page rather
  // than competing first-come for one pool. Any share a group does not use is
  // then redistributed among the groups that filled theirs.
  //
  // Groups are evaluated in a fixed DAILY → WEEKLY anchors → MONTHLY anchors
  // order and the loop returns as soon as one fills the page, so a shared
  // budget let a large early-group backlog consume every run before later
  // groups were ever queried. That would turn catch-up into starvation.
  //
  // Keeping the fair first pass avoids starvation while redistribution is what
  // lets the largest group consume the whole page instead of only one third of
  // it.
  //
  // The first pass is WEIGHTED rather than split evenly. A new
  // `digest_preferences` row stores anchor day 1 unless the subject picks
  // another, so opted-in subjects concentrate in the default-anchor groups,
  // while each non-default anchor group holds however few subjects explicitly
  // chose that day. An even split therefore scaled the dominant group's
  // first-pass share with the number of DISTINCT ANCHORS in use: one user
  // picking a Friday weekly digest and one picking the 12th of the month
  // shrinks it from ~1/3 of the page to ~1/5, and a population using every
  // anchor drops it to ~1/39 — pushing nearly all real work into the
  // redistribution rounds and multiplying round trips for no gain. Weighting
  // keeps the fairness property (every group is still queried in the first
  // pass, so none can starve) while sizing the first pass roughly to where the
  // subjects actually are.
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
      // A subject whose anchor just changed gets a shortened TRANSITIONAL
      // period starting where its last digest ended, so the days between the
      // old and new anchors are covered exactly once instead of being dropped.
      // `candidates` already excluded anyone whose coverage reaches
      // `period.end`, so this can never produce an empty or inverted range.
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
    // Split by whether the row sits on the group's canonical anchored start.
    //
    // Canonical rows are settled by the `(subject, cadence, period_start)`
    // unique key: two concurrent fan-outs derive the SAME start, so one insert
    // wins and `skipDuplicates` makes the loser a no-op. That is the hot path
    // and it stays a single batch write.
    //
    // Transitional rows have a start derived from what the subject already has,
    // so two concurrent runs observing different overlapping histories can
    // derive DIFFERENT starts — distinct unique keys, both inserted, both
    // published. The unique key cannot settle that race, so those rows re-check
    // the overlap inside a Serializable transaction instead.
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
      // Budget-aware, like every other loop in this module. Each iteration is a
      // sequential Serializable transaction with up to three retries, so a page
      // dominated by transitional candidates — a mass anchor change, or a
      // low-cardinality `digests` table where PostgreSQL escalates SSI to
      // relation-level predicate locks and every insert retries — could run the
      // whole page before `publishDigestRecords` ever consulted the deadline,
      // overrunning `budgetMs` and letting the CronJob's `--retry` re-POST while
      // the first request is still running. Rows left uninserted here are simply
      // re-derived next run, which is already the contract for an exhausted
      // retry budget.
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
      // Without this the budget was enforced only BETWEEN pages, so a page that
      // started just under the deadline published all of it — up to `batchSize`
      // records past the budget. Rows left unpublished here stay PENDING with a
      // null stamp and are recovered by the sweep.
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

  // Groups the first pass never reached must stay eligible for redistribution.
  //
  // The shares are floored at 1 each, so they can sum above `batchSize` when
  // there are more groups than the page allows, and the loop above also exits on
  // the deadline. A group that was never queried has no `groupHasMore` entry, so
  // the `=== true` filter below would drop it — and because group order is fixed
  // (DAILY → WEEKLY asc → MONTHLY asc) and every call restarts from DAILY, it is
  // deterministically the SAME tail groups (high monthly anchors) that are
  // skipped, every run, with nothing rotating them forward. Seeding them as
  // backlogged is what makes "no group can starve" true rather than merely
  // true-at-the-production-batch-size.
  for (const group of groups) {
    const key = groupKey(group);
    if (!groupHasMore.has(key)) groupHasMore.set(key, true);
  }

  // Reclaim unused shares in fair rounds. A round that inserts nothing can
  // happen when another fan-out wins every unique-key race; stop rather than
  // spinning, and let the next request observe the committed winners.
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
    // A full reconciliation page means there is very likely more stranded work.
    // After a crash the stranded rows already exist, so the candidate query's
    // NOT EXISTS filters them out and `processed` is 0 with `cadenceHasMore`
    // false — without this term the drain loop would exit after one iteration
    // and clear the backlog at RECONCILE_LIMIT per cron run.
    hasMore:
      Date.now() >= deadline ||
      backlogged.length > 0 ||
      processed >= batchSize ||
      reconciled >= RECONCILE_LIMIT,
  };
}
