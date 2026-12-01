import { createHash } from 'node:crypto';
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
import {
  resolveOrgEntitlements,
  resolveUserEntitlements,
} from '@/lib/billing/entitlements';
import { publishDigestJob } from './digest-job-publisher-composition';
import { digestClaimLeaseMs } from './config';
import { isOrgDigestEligible, isUserDigestEligible } from './eligibility';
import { cadenceEnabled } from './periods';
import type { DigestJobEvent } from './job-event';
import { hasSpendableCredits, resolveDigestPayer } from './digest-billing';

export interface DigestPublishRecord {
  id: number;
  externalId: string;
  subjectType: DigestSubjectType;
  cadence: DigestCadence;
  periodStart: Date;
  periodEnd: Date;
}

type PublishDigestJob = (
  event: DigestJobEvent,
) => ReturnType<typeof publishDigestJob>;

interface PublishDigestRecordsOptions {
  enqueuedAt: Date;
  concurrency?: number;
  publish?: PublishDigestJob;
  /**
   * Epoch-ms bound on how long this call may keep starting work.
   *
   * Workers stop claiming NEW records once it passes; in-flight publishes run
   * to completion so a record is never left half-processed. Unattempted rows
   * keep `status: 'PENDING'` with a null `enqueuedAt`, which is precisely what
   * the reconciliation sweep recovers — so overrunning is never required for
   * correctness, only for promptness.
   *
   * Without this the caller's `budgetMs` was enforced only BETWEEN pages: once
   * a page started, all of it published. At `batchSize: 500` that is up to 500
   * publishes past the budget, which can push the response past the fan-out
   * CronJob's `--max-time` and let its `--retry` re-POST while the first
   * request is still running.
   */
  deadline?: number;
  /**
   * Whether a definitively-failed publish may delete its row. Defaults to
   * `true`, which is correct only when the CALLER CREATED the rows in this same
   * call — the cleanup then removes work nothing else can see.
   *
   * Pass `false` for pre-existing rows. Deleting one would destroy data this
   * call did not create: a back-period digest that fan-out will never recreate
   * (it only ever rebuilds `previousDigestPeriod`), and, worse, a row another
   * fan-out is concurrently publishing — that row still matches
   * `enqueuedAt: null` until its stamp lands, so the delete slips underneath
   * it and the concurrent `digest.update` then throws P2025, which is not a
   * `DigestJobNotPublishedError` and so escapes as an unhandled 500 for the
   * whole fan-out run.
   */
  deleteOnFailure?: boolean;
}

const DEFAULT_PUBLISH_CONCURRENCY = 25;
const MAX_PUBLISH_CONCURRENCY = 50;

const DIGEST_PUBLISH_SELECT = {
  id: true,
  externalId: true,
  subjectType: true,
  cadence: true,
  periodStart: true,
  periodEnd: true,
} as const;

class DigestJobNotPublishedError extends Error {
  constructor(
    readonly recordId: number,
    status: string,
    cause?: unknown,
  ) {
    super(
      cause instanceof Error ? cause.message : `Digest job publish ${status}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'DigestJobNotPublishedError';
  }
}

export class DigestSubjectNotFoundError extends Error {
  constructor(
    readonly subjectType: DigestSubjectType,
    readonly subjectExternalId: string,
  ) {
    super(`${subjectType.toLowerCase()} digest subject was not found`);
    this.name = 'DigestSubjectNotFoundError';
  }
}

function boundedConcurrency(
  value: number | undefined,
  recordCount: number,
): number {
  const configured =
    value === undefined || !Number.isInteger(value) || value < 1
      ? DEFAULT_PUBLISH_CONCURRENCY
      : Math.min(value, MAX_PUBLISH_CONCURRENCY);
  return Math.min(configured, Math.max(recordCount, 1));
}

function eventForRecord(record: DigestPublishRecord): DigestJobEvent {
  return {
    schemaVersion: 1,
    digestExternalId: record.externalId,
    subjectType: record.subjectType,
    cadence: record.cadence,
    periodStart: record.periodStart.toISOString(),
    periodEnd: record.periodEnd.toISOString(),
  };
}

/**
 * Publish and stamp digest rows with bounded concurrency.
 *
 * Only rows whose publish definitively failed are safe to delete. A stamp write
 * can fail after Pub/Sub accepted the message; retaining that row lets the
 * reconciliation sweep recover it instead of deleting a digest whose job may
 * already be running.
 *
 * Returns the number of records that were published AND stamped. With
 * `options.deadline` set this can be fewer than `records.length`; the shortfall
 * is left for the sweep.
 *
 * The stamp is written per record rather than batched into one `updateMany`
 * after the publish wave. Batching would cut the query count, but it widens the
 * published-but-unstamped window from the in-flight concurrency slice to the
 * whole page: a pod killed mid-page would leave up to `batchSize` rows looking
 * unpublished, and the sweep's stranded-PENDING arm would republish every one
 * of them. That is the amplification this module is built to avoid.
 */
export async function publishDigestRecords(
  records: readonly DigestPublishRecord[],
  options: PublishDigestRecordsOptions,
): Promise<number> {
  if (records.length === 0) return 0;
  const publish = options.publish ?? publishDigestJob;
  const { deadline } = options;
  const failures: Array<{ index: number; error: unknown }> = [];
  let nextIndex = 0;
  let published = 0;
  // `disabled` is a configuration state, not a per-record transport failure:
  // `AsyncPublisher.publish()` returns it without throwing whenever
  // DIGEST_PUBLISH_ENABLED is false. Treating it as a failure deleted the row
  // that was just created and then threw, so flipping `canopy-digests-enabled`
  // on before the env var — which is possible, because they are independent
  // switches and prod ships the fan-out CronJob enabled with publishing off —
  // produced create-then-delete churn on every candidate and a red daily Job.
  //
  // Leaving the row PENDING with a null stamp is exactly the state the
  // reconciliation sweep is built to recover, so the backlog survives until
  // publishing is turned on.
  //
  // It is also process-wide, so the first one ends the wave instead of making
  // the same doomed call once per record.
  let publishingDisabled = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (publishingDisabled) return;
      // Checked before claiming an index, so an exhausted budget leaves the
      // remaining rows untouched rather than partially processed.
      if (deadline !== undefined && Date.now() >= deadline) return;
      const index = nextIndex;
      nextIndex += 1;
      const record = records[index];
      if (record === undefined) return;
      try {
        let result: Awaited<ReturnType<PublishDigestJob>>;
        try {
          result = await publish(eventForRecord(record));
        } catch (error) {
          throw new DigestJobNotPublishedError(record.id, 'failed', error);
        }
        if (result.status === 'disabled') {
          publishingDisabled = true;
          return;
        }
        if (result.status !== 'published') {
          throw new DigestJobNotPublishedError(record.id, result.status);
        }
        await prisma.digest.update({
          where: { id: record.id },
          data: { enqueuedAt: options.enqueuedAt },
        });
        published += 1;
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: boundedConcurrency(options.concurrency, records.length) },
      worker,
    ),
  );

  const unpublishedIds =
    options.deleteOnFailure === false
      ? []
      : failures.flatMap(({ error }) =>
          error instanceof DigestJobNotPublishedError ? [error.recordId] : [],
        );
  if (unpublishedIds.length > 0) {
    await prisma.digest.deleteMany({
      where: {
        id: { in: unpublishedIds },
        status: 'PENDING',
        enqueuedAt: null,
      },
    });
  }
  if (failures.length > 0) {
    failures.sort((left, right) => left.index - right.index);
    throw failures[0]?.error;
  }
  return published;
}

export interface EnqueueDigestForSubjectInput {
  subjectType: DigestSubjectType;
  subjectExternalId: string;
  cadence: DigestCadence;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
}

export type EnqueueDigestForSubjectResult = {
  /**
   * `enqueued` created and published a new row. `requeued` republished an
   * existing row that was stranded (`PENDING` with no job anywhere).
   * `already_exists` means a live row is present and was left alone.
   *
   * `publishing_disabled` means the row is committed but no job was published,
   * because `DIGEST_PUBLISH_ENABLED` is false. The row is `PENDING` with no
   * stamp, so the reconciliation sweep picks it up once publishing is on.
   * Reported distinctly because an operator who just asked for a digest and got
   * `enqueued` would reasonably expect one to arrive.
   */
  status: 'already_exists' | 'enqueued' | 'publishing_disabled' | 'requeued';
  digestExternalId: string;
};

export class DigestSubjectIneligibleError extends Error {
  constructor(
    readonly subjectType: DigestSubjectType,
    readonly subjectExternalId: string,
    readonly reason: string,
  ) {
    super(
      `${subjectType.toLowerCase()} digest subject is ineligible: ${reason}`,
    );
    this.name = 'DigestSubjectIneligibleError';
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

/**
 * Mirror of the fan-out candidate query's subject predicates
 * (`fanout-service.ts` `candidates()`): `u.status = 'ACTIVE' AND
 * u.is_service_account = false AND u.is_anonymous = false` for users, `o.deleted_at IS NULL` for orgs.
 *
 * Reject before creating a row even though the worker rechecks eligibility.
 * Billing entitlement does not describe account status or whether a user has
 * signed in, so free access must not enroll anonymous guests in digests.
 *
 * Kept as an explicit predicate rather than folded into the `findUnique`
 * filter so the rejection can name which invariant failed.
 */
function userIneligibilityReason(user: {
  status: string;
  isServiceAccount: boolean;
  isAnonymous: boolean;
}): string | null {
  if (user.isAnonymous) return 'anonymous accounts do not receive digests';
  if (user.isServiceAccount) return 'service accounts do not receive digests';
  if (user.status !== 'ACTIVE') return `account status is ${user.status}`;
  return null;
}

/**
 * The rest of the mirror: cadence preference and billing entitlement.
 *
 * Rejecting here rather than letting the worker sort it out is what keeps a
 * mis-typed manual enqueue from being destructive. The worker's answer to an
 * ineligible subject is `markIneligible`, which parks the row as
 * `SKIPPED_INELIGIBLE` — deliberately a TERMINAL tombstone, because fan-out's
 * `NOT EXISTS` guard is the only dedupe and a deleted row is immediately
 * re-creatable. So an accepted-then-rejected enqueue does not merely waste a
 * round trip: it permanently blocks that `(subject, cadence, period_start)`
 * from ever producing a real digest, including after the user re-enables the
 * cadence or their trial starts.
 *
 * A 409 that names the failed invariant costs the operator one retry. The
 * tombstone costs a period that cannot be recovered through any supported path.
 */
async function subjectIneligibilityReason(
  subjectType: DigestSubjectType,
  subjectId: number,
  subjectExternalId: string,
  cadence: DigestCadence,
): Promise<string | null> {
  const preference = await prisma.digestPreference.findFirst({
    where:
      subjectType === 'USER'
        ? { userId: subjectId }
        : {
            organizationId: subjectId,
          },
    select: { daily: true, weekly: true, monthly: true },
  });
  if (!cadenceEnabled(cadence, preference)) {
    return `${cadence.toLowerCase()} digests are disabled for this subject`;
  }

  const eligible =
    subjectType === 'USER'
      ? isUserDigestEligible(await resolveUserEntitlements(subjectExternalId))
      : isOrgDigestEligible(await resolveOrgEntitlements(subjectExternalId));
  return eligible ? null : 'subject is not entitled to digests';
}

export async function enqueueDigestForSubject(
  input: EnqueueDigestForSubjectInput,
): Promise<EnqueueDigestForSubjectResult> {
  const subject =
    input.subjectType === 'USER'
      ? await prisma.user.findUnique({
          where: { externalId: input.subjectExternalId },
          select: {
            id: true,
            status: true,
            isServiceAccount: true,
            isAnonymous: true,
          },
        })
      : await prisma.organization.findUnique({
          where: { externalId: input.subjectExternalId },
          select: { id: true, deletedAt: true, personalOwnerUserId: true },
        });
  if (
    subject === null ||
    ('deletedAt' in subject && subject.deletedAt !== null) ||
    ('personalOwnerUserId' in subject && subject.personalOwnerUserId != null)
  ) {
    throw new DigestSubjectNotFoundError(
      input.subjectType,
      input.subjectExternalId,
    );
  }
  if ('status' in subject) {
    const reason = userIneligibilityReason(subject);
    if (reason !== null) {
      throw new DigestSubjectIneligibleError(
        input.subjectType,
        input.subjectExternalId,
        reason,
      );
    }
  }
  const downstreamReason = await subjectIneligibilityReason(
    input.subjectType,
    subject.id,
    input.subjectExternalId,
    input.cadence,
  );
  if (downstreamReason !== null) {
    throw new DigestSubjectIneligibleError(
      input.subjectType,
      input.subjectExternalId,
      downstreamReason,
    );
  }

  const subjectWhere =
    input.subjectType === 'USER'
      ? { userId: subject.id }
      : { organizationId: subject.id };
  const existingWhere = {
    ...subjectWhere,
    cadence: input.cadence,
    periodStart: input.periodStart,
  };
  const existing = await prisma.digest.findFirst({
    where: existingWhere,
    select: { ...DIGEST_PUBLISH_SELECT, status: true, enqueuedAt: true },
  });
  if (existing !== null) {
    // A `PENDING` row with no `enqueuedAt` stamp has no job anywhere: the
    // publish threw, or the process died between the insert and the publish.
    // The reconciliation sweep will eventually recover it, but re-kicking a
    // stuck digest is a primary use case for a manual enqueue endpoint, and
    // reporting `already_exists` for it would be a silent no-op dressed as
    // success. Republishing is safe for exactly the reason the sweep is: the
    // stamp is what proves a job exists, and `claimDigest` absorbs a duplicate
    // delivery.
    if (existing.status === 'PENDING' && existing.enqueuedAt === null) {
      // `deleteOnFailure: false` because this row is NOT ours. The default
      // cleanup is scoped to rows the same call created; here a failed publish
      // would delete a pre-existing digest, and could race a concurrent
      // fan-out publish of the same row into a P2025 that 500s that run.
      const republished = await publishDigestRecords([existing], {
        enqueuedAt: input.now,
        deleteOnFailure: false,
      });
      return {
        status: republished === 1 ? 'requeued' : 'publishing_disabled',
        digestExternalId: existing.externalId,
      };
    }
    return {
      status: 'already_exists',
      digestExternalId: existing.externalId,
    };
  }

  let created: DigestPublishRecord;
  try {
    created = await prisma.digest.create({
      data: {
        subjectType: input.subjectType,
        ...subjectWhere,
        cadence: input.cadence,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
      },
      select: DIGEST_PUBLISH_SELECT,
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const winner = await prisma.digest.findFirst({
      where: existingWhere,
      select: { externalId: true },
    });
    if (winner === null) throw error;
    return {
      status: 'already_exists',
      digestExternalId: winner.externalId,
    };
  }

  const publishedCount = await publishDigestRecords([created], {
    enqueuedAt: input.now,
  });
  return {
    status: publishedCount === 1 ? 'enqueued' : 'publishing_disabled',
    digestExternalId: created.externalId,
  };
}

export class DigestOnDemandConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DigestOnDemandConflictError';
  }
}

export class DigestInsufficientCreditsError extends Error {
  constructor() {
    super('Insufficient AI credits');
    this.name = 'DigestInsufficientCreditsError';
  }
}

/**
 * Too many recent requests produced real work but no charge.
 *
 * Credits meter requests that reach a successful gateway completion; they do NOT
 * meter the two terminal outcomes that bill nothing. A gateway 5xx or timeout
 * throws before a cost is extractable, so the row exhausts `DIGEST_MAX_ATTEMPTS`
 * and lands `FAILED` — and `FAILED` leaves the in-flight set, so the identical
 * range can be requested again immediately, buying a fresh attempt budget every
 * time. `SKIPPED_EMPTY` runs a full org-wide rollup over a window up to 90 days
 * and likewise bills nothing.
 *
 * The single-in-flight guard bounds burst but not sustained volume, so this
 * ceiling replaces the `ON_DEMAND_ATTEMPT_BUDGET_MULTIPLIER` cap that the quota
 * removal took with it. It is deliberately NOT a quota: it counts only unbilled
 * terminal rows, so a paying user is never limited by it.
 */
export class DigestUnbilledWorkLimitError extends Error {
  constructor() {
    super(
      'Too many recent digest requests failed or produced no activity; try again later',
    );
    this.name = 'DigestUnbilledWorkLimitError';
  }
}

/** Rolling window for the unbilled-work ceiling. */
const UNBILLED_WORK_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Terminal unbilled on-demand rows allowed per subject per window.
 *
 * Sized well above any plausible legitimate run of empty ranges or transient
 * gateway failures, because tripping it refuses a request a user may genuinely
 * want. It exists to bound a deterministic failure loop, not to ration.
 *
 * In-progress ranges are a second source of unbilled rows: they skip dedupe by
 * design, so a quiet user re-requesting today can accumulate `SKIPPED_EMPTY`
 * rows that a closed range would have collapsed into one. 20 per rolling day
 * still clears that by a wide margin — reaching it takes 20 empty same-day
 * requests — so the sizing holds, but it is no longer only failure-shaped
 * traffic that counts against it.
 */
const MAX_UNBILLED_ON_DEMAND_ROWS = 20;

export interface RequestOnDemandDigestInput {
  subjectType: DigestSubjectType;
  subjectExternalId: string;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
  requestedByUserId: number;
  /**
   * Trusted MCP request identity. HTTP callers intentionally omit this so
   * their existing repeat and route semantics remain unchanged.
   */
  idempotency?: DigestRequestIdempotencyContext;
}

export interface DigestRequestIdempotencyContext {
  connectionExternalId: string;
  toolName: 'digests_request';
  key: string;
}

export type RequestOnDemandDigestResult = {
  status: 'already_exists' | 'enqueued' | 'publishing_disabled';
  digestExternalId: string;
};

export class DigestRequestIdempotencyConflictError extends Error {
  constructor() {
    super('This idempotency key was already used with different arguments');
    this.name = 'DigestRequestIdempotencyConflictError';
  }
}

export class DigestRequestIdempotencyInProgressError extends Error {
  constructor() {
    super(
      'The digest request is still in progress; retry with the same idempotency key',
    );
    this.name = 'DigestRequestIdempotencyInProgressError';
  }
}

export class DigestRequestIdempotencyKeyError extends Error {
  constructor() {
    super(
      'idempotencyKey must be printable ASCII without whitespace (1-128 characters)',
    );
    this.name = 'DigestRequestIdempotencyKeyError';
  }
}

type DigestRequestReceipt = {
  argumentHash: string;
  digestExternalId: string;
  state: 'publishing' | 'settled';
  status?: RequestOnDemandDigestResult['status'];
};

type DigestRequestReceiptRow = {
  id: number;
  externalId: string;
  enqueuedAt: Date | null;
  status: string;
  receipt: Prisma.JsonValue | null;
};

type DigestRequestIdempotencyHashes = {
  keyHash: string;
  argumentHash: string;
};

type DigestRequestIdempotencyInput = Pick<
  RequestOnDemandDigestInput,
  | 'subjectType'
  | 'subjectExternalId'
  | 'periodStart'
  | 'periodEnd'
  | 'idempotency'
>;

export interface ReconcileOnDemandDigestRequestInput extends Omit<
  DigestRequestIdempotencyInput,
  'idempotency'
> {
  idempotency: DigestRequestIdempotencyContext;
}

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;
const LOWER_SHA256_PATTERN = /^[0-9a-f]{64}$/;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function idempotencyHashes(
  input: DigestRequestIdempotencyInput,
): DigestRequestIdempotencyHashes | null {
  const context = input.idempotency;
  if (context === undefined) return null;
  if (!IDEMPOTENCY_KEY_PATTERN.test(context.key)) {
    throw new DigestRequestIdempotencyKeyError();
  }
  const canonicalArguments = JSON.stringify({
    subjectType: input.subjectType,
    subjectExternalId: input.subjectExternalId.toLowerCase(),
    periodStart: input.periodStart.toISOString(),
    periodEnd: input.periodEnd.toISOString(),
  });
  return {
    keyHash: sha256(
      JSON.stringify([
        context.connectionExternalId,
        context.toolName,
        context.key,
      ]),
    ),
    argumentHash: sha256(canonicalArguments),
  };
}

async function acquireDigestRequestKeyLock(
  tx: Prisma.TransactionClient,
  keyHash: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`digest-mcp-key:${keyHash}`}, 0))`;
}

async function acquireDigestRequestSubjectLock(
  tx: Prisma.TransactionClient,
  subjectType: DigestSubjectType,
  subjectId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`digest-mcp-subject:${subjectType}:${subjectId}`}, 0))`;
}

function isJsonObject(
  value: Prisma.JsonValue | null,
): value is Prisma.JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseDigestRequestReceipt(
  value: Prisma.JsonValue | null,
): DigestRequestReceipt | null {
  if (!isJsonObject(value)) return null;
  const argumentHash = value.argumentHash;
  const digestExternalId = value.digestExternalId;
  const state = value.state;
  const status = value.status;
  if (
    typeof argumentHash !== 'string' ||
    !LOWER_SHA256_PATTERN.test(argumentHash) ||
    typeof digestExternalId !== 'string' ||
    (state !== 'publishing' && state !== 'settled')
  ) {
    return null;
  }
  if (state === 'publishing') {
    return { argumentHash, digestExternalId, state };
  }
  if (
    status !== 'already_exists' &&
    status !== 'enqueued' &&
    status !== 'publishing_disabled'
  ) {
    return null;
  }
  return { argumentHash, digestExternalId, state, status };
}

async function writeDigestRequestReceipt(
  tx: Prisma.TransactionClient,
  digestId: number,
  keyHash: string,
  argumentHash: string,
  digestExternalId: string,
  receipt:
    | { state: 'publishing' }
    | {
        state: 'settled';
        status: RequestOnDemandDigestResult['status'];
      },
): Promise<void> {
  const stored = JSON.stringify({
    argumentHash,
    digestExternalId,
    ...receipt,
  });
  const changed = await tx.$executeRaw(Prisma.sql`
    UPDATE "digests"
    SET "mcp_request_receipts" = jsonb_set(
      "mcp_request_receipts",
      ARRAY[${keyHash}]::text[],
      ${stored}::jsonb,
      true
    )
    WHERE "id" = ${digestId}
  `);
  if (changed !== 1)
    throw new Error('Digest request receipt could not be stored');
}

async function findDigestRequestReplay(
  tx: Prisma.TransactionClient,
  hashes: DigestRequestIdempotencyHashes,
): Promise<RequestOnDemandDigestResult | null> {
  const rows = await tx.$queryRaw<DigestRequestReceiptRow[]>(Prisma.sql`
    SELECT "id", "external_id" AS "externalId", "enqueued_at" AS "enqueuedAt",
      "status"::text AS "status",
      "mcp_request_receipts" -> ${hashes.keyHash} AS "receipt"
    FROM "digests"
    WHERE "mcp_request_receipts" ? ${hashes.keyHash}
    LIMIT 2
  `);
  if (rows.length > 1) {
    throw new Error('Digest request idempotency receipt is not unique');
  }
  const row = rows[0];
  if (row === undefined) return null;
  const receipt = parseDigestRequestReceipt(row.receipt);
  if (receipt === null) {
    throw new Error('Digest request idempotency receipt is invalid');
  }
  if (receipt.argumentHash !== hashes.argumentHash) {
    throw new DigestRequestIdempotencyConflictError();
  }
  if (receipt.state === 'settled') {
    return {
      status: receipt.status ?? 'enqueued',
      digestExternalId: receipt.digestExternalId,
    };
  }
  // A completed publish can be detected even if the process died before it
  // settled the receipt: the publish stamp is set, or the worker has already
  // moved the row past PENDING. Settle that receipt locally; never republish.
  if (row.enqueuedAt !== null || row.status !== 'PENDING') {
    await writeDigestRequestReceipt(
      tx,
      row.id,
      hashes.keyHash,
      hashes.argumentHash,
      receipt.digestExternalId,
      { state: 'settled', status: 'enqueued' },
    );
    return {
      status: 'enqueued',
      digestExternalId: receipt.digestExternalId,
    };
  }
  // An un-stamped PENDING row is owned by the existing reconciliation sweep.
  // Replaying it here as a new publish could duplicate a job after a crash.
  throw new DigestRequestIdempotencyInProgressError();
}

/**
 * Read a durable keyed receipt without starting or re-publishing a digest.
 * Confirmed-tool recovery uses this when the action outcome write is uncertain.
 */
export async function reconcileOnDemandDigestRequest(
  input: ReconcileOnDemandDigestRequestInput,
): Promise<RequestOnDemandDigestResult | null> {
  const hashes = idempotencyHashes(input);
  if (hashes === null) return null;
  return runSerializableOnDemandWrite(async (tx) => {
    await acquireDigestRequestKeyLock(tx, hashes.keyHash);
    try {
      return await findDigestRequestReplay(tx, hashes);
    } catch (error) {
      if (error instanceof DigestRequestIdempotencyInProgressError) return null;
      throw error;
    }
  });
}

async function settleDigestRequestReceipt(
  digestId: number,
  keyHash: string,
  argumentHash: string,
  digestExternalId: string,
  status: RequestOnDemandDigestResult['status'],
): Promise<void> {
  const stored = JSON.stringify({
    argumentHash,
    digestExternalId,
    state: 'settled',
    status,
  });
  const changed = await prisma.$executeRaw(Prisma.sql`
    UPDATE "digests"
    SET "mcp_request_receipts" = jsonb_set(
      "mcp_request_receipts",
      ARRAY[${keyHash}]::text[],
      ${stored}::jsonb,
      true
    )
    WHERE "id" = ${digestId}
  `);
  if (changed !== 1)
    throw new Error('Digest request receipt could not be settled');
}

const ON_DEMAND_DUPLICATE_STATUSES = [
  'PENDING',
  'GENERATING',
  'READY',
  'SKIPPED_EMPTY',
] as const;

async function runSerializableOnDemandWrite<TResult>(
  write: (tx: Prisma.TransactionClient) => Promise<TResult>,
): Promise<TResult> {
  try {
    return await runSerializableWrite(write);
  } catch (error) {
    if (!isWriteConflict(error)) throw error;
    throw new DigestOnDemandConflictError(
      'On-demand digest request conflicted; retry the request',
    );
  }
}

/**
 * Create one user-requested digest receipt. Publishing is
 * intentionally outside the Serializable transaction so a Pub/Sub round trip
 * never pins a database connection.
 */
export async function requestOnDemandDigest(
  input: RequestOnDemandDigestInput,
): Promise<RequestOnDemandDigestResult> {
  const hashes = idempotencyHashes(input);
  if (hashes !== null) {
    // A keyed replay is resolved before eligibility, billing, the abuse
    // ceiling, or any publish attempt. It must return the original receipt
    // even if those live conditions changed after the first accepted call.
    const replay = await runSerializableOnDemandWrite(async (tx) => {
      await acquireDigestRequestKeyLock(tx, hashes.keyHash);
      return findDigestRequestReplay(tx, hashes);
    });
    if (replay !== null) return replay;
  }

  const subject =
    input.subjectType === 'USER'
      ? await prisma.user.findUnique({
          where: { externalId: input.subjectExternalId },
          select: {
            id: true,
            status: true,
            isServiceAccount: true,
            isAnonymous: true,
          },
        })
      : await prisma.organization.findUnique({
          where: { externalId: input.subjectExternalId },
          select: { id: true, deletedAt: true, personalOwnerUserId: true },
        });
  if (
    subject === null ||
    ('deletedAt' in subject && subject.deletedAt !== null) ||
    ('personalOwnerUserId' in subject && subject.personalOwnerUserId != null)
  ) {
    throw new DigestSubjectNotFoundError(
      input.subjectType,
      input.subjectExternalId,
    );
  }
  if ('status' in subject) {
    const reason = userIneligibilityReason(subject);
    if (reason !== null) {
      throw new DigestSubjectIneligibleError(
        input.subjectType,
        input.subjectExternalId,
        reason,
      );
    }
  }
  const downstreamReason = await subjectIneligibilityReason(
    input.subjectType,
    subject.id,
    input.subjectExternalId,
    'ON_DEMAND',
  );
  if (downstreamReason !== null) {
    throw new DigestSubjectIneligibleError(
      input.subjectType,
      input.subjectExternalId,
      downstreamReason,
    );
  }

  const payer = await resolveDigestPayer({
    subjectType: input.subjectType,
    subjectId: subject.id,
    cadence: 'ON_DEMAND',
    requestedByUserId: input.requestedByUserId,
  });
  // "We cannot tell who pays" is NOT "the payer is broke". `resolveDigestPayer`
  // returns null only for an organization row that no longer resolves or one
  // with no requester attribution to charge — neither is a funding problem, and
  // answering 402 `insufficient_credits` told the requester to top up a wallet
  // that would not have been debited anyway. 404 matches what the subject
  // lookup above already returns for an org that is gone.
  if (payer === null) {
    throw new DigestSubjectNotFoundError(
      input.subjectType,
      input.subjectExternalId,
    );
  }
  if (!(await hasSpendableCredits(payer))) {
    throw new DigestInsufficientCreditsError();
  }
  const subjectFilter =
    input.subjectType === 'USER'
      ? { userId: subject.id }
      : { organizationId: subject.id };

  // Bound work that runs but bills nothing. See `DigestUnbilledWorkLimitError`.
  // Checked outside the serializable write because it is an advisory ceiling,
  // not an invariant: a small overshoot under concurrency is harmless, and the
  // single-in-flight guard inside the write already serializes the common case.
  const unbilledTerminalRows = await prisma.digest.count({
    where: {
      ...subjectFilter,
      cadence: 'ON_DEMAND',
      OR: [
        {
          status: { in: ['FAILED', 'SKIPPED_EMPTY'] },
          billedCredits: null,
        },
        // The report is readable, but its positive-cost debit failed. It is
        // still unbilled work until reconciliation clears the durable payload.
        { status: 'READY', billingPending: { not: Prisma.DbNull } },
      ],
      createdAt: {
        gte: new Date(input.now.getTime() - UNBILLED_WORK_WINDOW_MS),
      },
    },
  });
  if (unbilledTerminalRows >= MAX_UNBILLED_ON_DEMAND_ROWS) {
    throw new DigestUnbilledWorkLimitError();
  }

  const writeResult = await runSerializableOnDemandWrite(async (tx) => {
    if (hashes !== null) {
      // Every keyed operation acquires the key lock before its subject lock.
      // The subject lock makes distinct keys for the same settled range append
      // their receipts serially. No path takes these locks in reverse order,
      // and neither lock survives the transaction or a Pub/Sub round trip.
      await acquireDigestRequestKeyLock(tx, hashes.keyHash);
      const replay = await findDigestRequestReplay(tx, hashes);
      if (replay !== null) return { kind: 'replay' as const, result: replay };
      await acquireDigestRequestSubjectLock(tx, input.subjectType, subject.id);
    }

    // A range whose end is still in the future is not settled: the same
    // endDate re-requested later covers more work, so treating it as a
    // duplicate would pin the requester to whatever the day looked like the
    // first time they asked. Only closed ranges dedupe.
    //
    // `createdAt` carries the same rule ACROSS the close. The exemption above
    // only asks whether the period is open RIGHT NOW, but the dedupe question
    // is whether the existing digest covers the WHOLE period. Without the
    // stamp check: ask for today at 09:00Z, get a READY row covering
    // 00:00-09:00Z, and once midnight passes that range satisfies
    // `periodEnd <= now`, so the partial row matches and every later request
    // for that day answers `already_exists`. The requester is locked out of
    // the complete day permanently, with no other range they can submit to
    // get it. Requiring the row to POSTDATE the period it claims to cover is
    // the conservative form: a row created before but generated after the
    // close merely permits one redundant re-request, while closed-range
    // dedupe is untouched because those rows are always created after.
    const duplicate =
      input.periodEnd <= input.now
        ? await tx.digest.findFirst({
            where: {
              ...subjectFilter,
              cadence: 'ON_DEMAND',
              periodStart: input.periodStart,
              periodEnd: input.periodEnd,
              status: { in: [...ON_DEMAND_DUPLICATE_STATUSES] },
              createdAt: { gte: input.periodEnd },
            },
            select: {
              id: true,
              externalId: true,
              status: true,
              enqueuedAt: true,
            },
          })
        : null;
    if (duplicate !== null) {
      // A keyed request must not persist an `already_exists` receipt on an
      // unstamped PENDING row: a definitive publish failure may still delete
      // that row, which would erase the accepted receipt. Once the publish
      // stamp exists, the existing duplicate result is durable and replayable.
      if (
        hashes !== null &&
        duplicate.status === 'PENDING' &&
        duplicate.enqueuedAt === null
      ) {
        throw new DigestRequestIdempotencyInProgressError();
      }
      const result = {
        status: 'already_exists' as const,
        digestExternalId: duplicate.externalId,
      };
      if (hashes !== null) {
        await writeDigestRequestReceipt(
          tx,
          duplicate.id,
          hashes.keyHash,
          hashes.argumentHash,
          duplicate.externalId,
          { state: 'settled', status: result.status },
        );
      }
      return { kind: 'duplicate' as const, result };
    }

    // Age-bounded on the PUBLISH STAMP, not on status alone.
    //
    // A `PENDING` row with no `enqueuedAt` has no job anywhere: publishing was
    // disabled (the POST returns 200 `publishing_disabled` and leaves the row),
    // or the process died between the insert and the publish. Matching it as
    // "already being generated" wedged the subject out of every further request
    // until publishing was re-enabled and the reconciliation sweep drained it —
    // indistinguishable, to the user, from a generation genuinely in progress.
    //
    // The stamp is what proves a job exists, the same reasoning
    // `enqueueDigestForSubject` and `reconcileStrandedPending` already apply. A
    // `GENERATING` row always has a live or reclaimable claim, so it is never
    // excluded here; only an unstamped `PENDING` older than the claim lease is.
    const strandedBefore = new Date(input.now.getTime() - digestClaimLeaseMs());
    const inFlight = await tx.digest.findFirst({
      where: {
        ...subjectFilter,
        cadence: 'ON_DEMAND',
        OR: [
          { status: 'GENERATING' },
          {
            status: 'PENDING',
            NOT: { enqueuedAt: null, createdAt: { lt: strandedBefore } },
          },
        ],
      },
      select: { externalId: true },
    });
    if (inFlight !== null) {
      throw new DigestOnDemandConflictError(
        'An on-demand digest is already being generated for this subject',
      );
    }

    const record = await tx.digest.create({
      data: {
        subjectType: input.subjectType,
        ...subjectFilter,
        cadence: 'ON_DEMAND',
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        requestedByUserId: input.requestedByUserId,
      },
      select: DIGEST_PUBLISH_SELECT,
    });
    if (hashes !== null) {
      await writeDigestRequestReceipt(
        tx,
        record.id,
        hashes.keyHash,
        hashes.argumentHash,
        record.externalId,
        { state: 'publishing' },
      );
    }
    return { kind: 'created' as const, record };
  });

  if (writeResult.kind === 'replay' || writeResult.kind === 'duplicate')
    return writeResult.result;
  const published = await publishDigestRecords([writeResult.record], {
    enqueuedAt: input.now,
  });
  const result: RequestOnDemandDigestResult = {
    status: published === 1 ? 'enqueued' : 'publishing_disabled',
    digestExternalId: writeResult.record.externalId,
  };
  if (hashes !== null) {
    await settleDigestRequestReceipt(
      writeResult.record.id,
      hashes.keyHash,
      hashes.argumentHash,
      result.digestExternalId,
      result.status,
    );
  }
  return result;
}
