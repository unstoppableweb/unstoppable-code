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
  deadline?: number;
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
  let publishingDisabled = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (publishingDisabled) return;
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
    if (existing.status === 'PENDING' && existing.enqueuedAt === null) {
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

export class DigestUnbilledWorkLimitError extends Error {
  constructor() {
    super(
      'Too many recent digest requests failed or produced no activity; try again later',
    );
    this.name = 'DigestUnbilledWorkLimitError';
  }
}

const UNBILLED_WORK_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_UNBILLED_ON_DEMAND_ROWS = 20;

export interface RequestOnDemandDigestInput {
  subjectType: DigestSubjectType;
  subjectExternalId: string;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
  requestedByUserId: number;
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
  throw new DigestRequestIdempotencyInProgressError();
}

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

export async function requestOnDemandDigest(
  input: RequestOnDemandDigestInput,
): Promise<RequestOnDemandDigestResult> {
  const hashes = idempotencyHashes(input);
  if (hashes !== null) {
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

  const unbilledTerminalRows = await prisma.digest.count({
    where: {
      ...subjectFilter,
      cadence: 'ON_DEMAND',
      OR: [
        {
          status: { in: ['FAILED', 'SKIPPED_EMPTY'] },
          billedCredits: null,
        },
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
      await acquireDigestRequestKeyLock(tx, hashes.keyHash);
      const replay = await findDigestRequestReplay(tx, hashes);
      if (replay !== null) return { kind: 'replay' as const, result: replay };
      await acquireDigestRequestSubjectLock(tx, input.subjectType, subject.id);
    }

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
