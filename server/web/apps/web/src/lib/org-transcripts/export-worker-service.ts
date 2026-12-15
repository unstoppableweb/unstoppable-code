import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeErrorMeta } from '@canopy/backend-logging';
import { ORG_TRANSCRIPT_EXPORT_RETENTION_DAYS } from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { classifyDatabaseAvailabilityError } from '@/lib/prisma-resilience';
import {
  createTranscriptExportWriteStream,
  deleteTranscriptExportObject,
  listTranscriptExportObjects,
  transcriptExportObjectKey,
  type TranscriptExportObject,
} from '@/lib/telemetry/transcript-export-storage';
import type { TelemetryEnv } from '@/lib/telemetry/secret-encryption';
import { DELETED_MEMBER, resolveMembers } from './access-log';
import { OrgTranscriptError } from './errors';
import { createExportDataKey, ExportSegmentEncryptor } from './export-crypto';
import { sendOrgTranscriptExportEmail } from './export-email';
import { parseExportFilters } from './export-filters';
import { ExportPermanentError, writeExportZip } from './export-zip';

const logger = loggerFor('transcript-export-worker');

export const EXPORT_MAX_ATTEMPTS = 3;
/** Backoff before the 2nd and 3rd attempts (and a 4th that never runs). */
const BACKOFF_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000];
export const EXPORT_HEARTBEAT_MS = 30_000;
export const EXPORT_STALE_AFTER_MS = 5 * 60_000;
export const EXPORT_DEADLINE_MS = 50 * 60_000;
const ORPHAN_MIN_AGE_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

type FailureReason = 'unreadable' | 'too_large' | 'storage_unavailable';

/** Storage and side effects, injectable so the golden can drive the worker with fakes. */
export interface ExportWorkerDependencies {
  createWriteStream(objectKey: string): Promise<Writable>;
  deleteObject(objectKey: string): Promise<void>;
  listObjects(): Promise<TranscriptExportObject[]>;
  sendEmail: typeof sendOrgTranscriptExportEmail;
  writeZip: typeof writeExportZip;
  env: TelemetryEnv;
  heartbeatMs: number;
  deadlineMs: number;
  /**
   * Aborts when the pod is told to stop (SIGTERM on a node scale-down or
   * eviction): the running export is requeued at once without spending its
   * attempt, instead of waiting out the stale lease.
   */
  stop?: AbortSignal;
}

export function defaultExportWorkerDependencies(
  env: TelemetryEnv = process.env,
): ExportWorkerDependencies {
  return {
    createWriteStream: createTranscriptExportWriteStream,
    deleteObject: deleteTranscriptExportObject,
    listObjects: listTranscriptExportObjects,
    sendEmail: sendOrgTranscriptExportEmail,
    writeZip: writeExportZip,
    env,
    heartbeatMs: EXPORT_HEARTBEAT_MS,
    deadlineMs: EXPORT_DEADLINE_MS,
  };
}

function backoff(attempts: number): number {
  return (
    BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1] ??
    BACKOFF_MS[0] ??
    0
  );
}

interface ErrorCause {
  name: string;
  code?: string | number;
  /** node-fetch's failure kind, for example `system` or `aborted`. */
  type?: string;
  status?: number;
  /** Code-less wrapped errors and the SDK's retry-exhausted error only. */
  message?: string;
}

const ERROR_CAUSE_DEPTH = 5;
const FETCH_ERROR_TYPE = /^[a-z][a-z-]{0,31}$/;
/** Bounds the regexes' work: messages are cut before scrubbing. */
const CAUSE_MESSAGE_INPUT_CHARS = 2048;
const CAUSE_MESSAGE_CHARS = 160;
/**
 * The upload SDK's own error when its retries run out. It wraps nothing, so
 * its message (the last response, as JSON) is the only record of the cause.
 */
const RETRY_EXHAUSTED_MESSAGE = /^Retry (?:total time )?limit exceeded/;

/**
 * A message with URLs, emails, anything slash-separated, IDs and long tokens
 * replaced, cut and capped. Each pattern is linear, and the input is cut
 * first, so a long message can't stall the worker.
 */
function scrubbedMessage(message: string): string {
  return message
    .slice(0, CAUSE_MESSAGE_INPUT_CHARS)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\S+@\S+/g, '<email>')
    .replace(/\S*\/\S*/g, '<path>')
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<id>',
    )
    .replace(/[A-Za-z0-9+_=-]{24,}/g, '<token>')
    .slice(0, CAUSE_MESSAGE_CHARS);
}

/**
 * Name, code, fetch failure kind and HTTP status for an error and each error
 * it wraps (`error`, which gaxios uses, then `cause`). A failed upload
 * otherwise logs only `Error` with no code, since gaxios keeps the underlying
 * failure one level down.
 *
 * A scrubbed message is added only where nothing else identifies the
 * failure: a wrapped error with no code (a request body stream that errored,
 * say), and the SDK's retry-exhausted error. Coded errors, including
 * database and driver errors whose messages can carry row values, never log
 * a message, nor does the top-level gaxios error, whose message holds the
 * request URL.
 */
function errorCauses(error: unknown): ErrorCause[] {
  const causes: ErrorCause[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (
    causes.length < ERROR_CAUSE_DEPTH &&
    typeof current === 'object' &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    const meta = safeErrorMeta(current);
    const type: unknown = Reflect.get(current, 'type');
    const status: unknown = Reflect.get(current, 'status');
    const message: unknown = Reflect.get(current, 'message');
    // Any code at all (a SQLSTATE such as 23505 isn't a loggable errorCode)
    // marks an error that can be identified without its message.
    const rawCode: unknown = Reflect.get(current, 'code');
    const anonymous =
      (rawCode === undefined || rawCode === null || rawCode === '') &&
      meta.prismaCode === undefined;
    const keptMessage =
      typeof message === 'string' &&
      message !== '' &&
      (causes.length === 0 ? RETRY_EXHAUSTED_MESSAGE.test(message) : anonymous)
        ? scrubbedMessage(message)
        : undefined;
    causes.push({
      name: meta.errorName,
      ...(meta.errorCode === undefined ? {} : { code: meta.errorCode }),
      ...(typeof type === 'string' && FETCH_ERROR_TYPE.test(type)
        ? { type }
        : {}),
      ...(typeof status === 'number' && Number.isInteger(status)
        ? { status }
        : {}),
      ...(keptMessage === undefined ? {} : { message: keptMessage }),
    });
    const wrapped: unknown = Reflect.get(current, 'error');
    current =
      wrapped instanceof Error ? wrapped : Reflect.get(current, 'cause');
  }
  return causes;
}

/**
 * A message-free summary (`Name`, `Name:code`, then the database connection
 * error class when there is one): raw messages can echo object paths.
 */
function safeErrorSummary(error: unknown): string {
  const meta = safeErrorMeta(error);
  const database = classifyDatabaseAvailabilityError(error);
  return [meta.errorName, meta.errorCode, database]
    .filter((part) => part !== undefined)
    .join(':');
}

interface ClaimedExport {
  id: number;
  externalId: string;
  organizationId: number;
  requestedByUserId: number | null;
  filtersJson: unknown;
  asOf: Date;
  attempts: number;
  /** The previous attempt's error summary: `ShutdownError` after a release. */
  lastError?: string | null;
}

/**
 * Stale `RUNNING` rows go back to `QUEUED` with backoff, or to `FAILED` once
 * they've used every attempt, so a crash-looping export can't retry forever.
 * Returns the rows that failed, for their emails.
 */
export async function reclaimStaleExports(now: Date): Promise<
  {
    id: number;
    external_id: string;
    organization_id: number;
    requested_by_user_id: number | null;
    session_count: number | null;
  }[]
> {
  const staleBefore = new Date(now.getTime() - EXPORT_STALE_AFTER_MS);
  const rows = await prisma.$queryRaw<
    {
      id: number;
      external_id: string;
      organization_id: number;
      requested_by_user_id: number | null;
      session_count: number | null;
      status: string;
    }[]
  >`
    UPDATE organization_transcript_exports
    SET status = (CASE WHEN attempts >= ${EXPORT_MAX_ATTEMPTS} THEN 'FAILED' ELSE 'QUEUED' END)::"OrganizationTranscriptExportStatus",
        -- A lease that kept going stale means the worker died mid-export (a
        -- crash, an eviction or OOM), not that the selection was too big.
        failure_reason = CASE WHEN attempts >= ${EXPORT_MAX_ATTEMPTS} THEN 'storage_unavailable' ELSE NULL END,
        not_before = ${now}::timestamp + make_interval(secs => (CASE
          WHEN attempts <= 1 THEN ${backoff(1) / 1000}
          WHEN attempts = 2 THEN ${backoff(2) / 1000}
          ELSE ${backoff(3) / 1000} END)::double precision),
        locked_by = NULL,
        locked_at = NULL,
        last_heartbeat_at = NULL,
        last_error = 'StaleLease',
        updated_at = ${now}
    WHERE status = 'RUNNING'
      AND (last_heartbeat_at IS NULL OR last_heartbeat_at < ${staleBefore})
    RETURNING id, external_id::text AS external_id, organization_id,
              requested_by_user_id, session_count, status::text AS status`;
  return rows.filter((row) => row.status === 'FAILED');
}

/** Claims one due `QUEUED` row, counting the attempt. */
export async function claimNextExport(
  now: Date,
  runId: string,
): Promise<ClaimedExport | null> {
  const [row] = await prisma.$queryRaw<
    {
      id: number;
      external_id: string;
      organization_id: number;
      requested_by_user_id: number | null;
      filters_json: unknown;
      as_of: Date;
      attempts: number;
      last_error: string | null;
    }[]
  >`
    UPDATE organization_transcript_exports
    SET status = 'RUNNING', locked_by = ${runId}, locked_at = ${now},
        last_heartbeat_at = ${now}, attempts = attempts + 1, updated_at = ${now}
    WHERE id = (
      SELECT id FROM organization_transcript_exports
      WHERE status = 'QUEUED' AND not_before <= ${now}
      ORDER BY not_before ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id, external_id::text AS external_id, organization_id,
              requested_by_user_id, filters_json, as_of, attempts, last_error`;
  if (row === undefined) return null;
  return {
    id: row.id,
    externalId: row.external_id,
    organizationId: row.organization_id,
    requestedByUserId: row.requested_by_user_id,
    filtersJson: row.filters_json,
    asOf: row.as_of,
    attempts: row.attempts,
    lastError: row.last_error,
  };
}

/** Every write to a claimed row is fenced on this run's lease. */
function fenced(row: ClaimedExport, runId: string) {
  return { id: row.id, lockedBy: runId, status: 'RUNNING' as const };
}

class LeaseLostError extends Error {
  constructor() {
    super('Export lease lost');
    this.name = 'LeaseLostError';
  }
}

class DeadlineError extends Error {
  constructor() {
    super('Export deadline reached');
    this.name = 'DeadlineError';
  }
}

class ShutdownError extends Error {
  constructor() {
    super('Export worker stopping');
    this.name = 'ShutdownError';
  }
}

export type ProcessOutcome =
  | 'ready'
  | 'requeued'
  | 'released'
  | 'failed'
  | 'deleted'
  | 'lease_lost';

/** Builds, encrypts and uploads one claimed export, then records the outcome under its lease. */
export async function processClaimedExport(
  row: ClaimedExport,
  runId: string,
  deps: ExportWorkerDependencies,
  clock: () => number = Date.now,
): Promise<ProcessOutcome> {
  const org = await prisma.organization.findUnique({
    where: { id: row.organizationId },
    select: { externalId: true, name: true, deletedAt: true },
  });
  if (org === null || org.deletedAt !== null) {
    const result = await prisma.organizationTranscriptExport.updateMany({
      where: fenced(row, runId),
      data: { status: 'DELETED', lockedBy: null, wrappedDataKey: null },
    });
    return result.count === 0 ? 'lease_lost' : 'deleted';
  }
  const filters = parseExportFilters(row.filtersJson);
  if (filters === null) {
    return fail(row, runId, deps, 'unreadable', 'InvalidFilters');
  }

  const objectKey = transcriptExportObjectKey(
    org.externalId,
    row.externalId,
    row.attempts,
  );
  const controller = new AbortController();
  let leaseLost = false;
  const deadline = setTimeout(
    () => controller.abort(new DeadlineError()),
    deps.deadlineMs,
  );
  const stop = () => controller.abort(new ShutdownError());
  if (deps.stop?.aborted === true) stop();
  deps.stop?.addEventListener('abort', stop, { once: true });
  const heartbeat = setInterval(() => {
    void prisma.organizationTranscriptExport
      .updateMany({
        where: fenced(row, runId),
        data: { lastHeartbeatAt: new Date(clock()) },
      })
      .then((result) => {
        if (result.count === 0) {
          leaseLost = true;
          controller.abort(new LeaseLostError());
        }
      })
      .catch((error: unknown) => {
        logger.warn('Export heartbeat failed', safeErrorMeta(error));
      });
  }, deps.heartbeatMs);
  let uploaded = false;
  let upload: Promise<void> | undefined;
  try {
    const requester =
      row.requestedByUserId === null
        ? null
        : await prisma.user.findUnique({
            where: { id: row.requestedByUserId },
            select: { id: true, externalId: true, name: true, email: true },
          });
    const members = await resolveMembers(row.organizationId, [requester]);
    const key = createExportDataKey(row.externalId, deps.env);
    const encryptor = new ExportSegmentEncryptor(key.dataKey, row.externalId);
    upload = deps.createWriteStream(objectKey).then((destination) => {
      uploaded = true;
      return pipeline(encryptor, destination);
    });
    // Abort the upload too when the build stops early, including a stop that
    // already landed (during the lookups above): otherwise the upload never
    // settles and the cleanup below waits on it forever.
    const abortUpload = () => encryptor.destroy(new Error('Export aborted'));
    if (controller.signal.aborted) abortUpload();
    else
      controller.signal.addEventListener('abort', abortUpload, { once: true });
    const [result] = await Promise.all([
      deps.writeZip(
        {
          orgId: row.organizationId,
          orgExternalId: org.externalId,
          orgName: org.name,
          exportExternalId: row.externalId,
          requester:
            requester === null
              ? null
              : (members.get(requester.id) ?? DELETED_MEMBER),
          filters,
          asOf: row.asOf,
          env: deps.env,
          signal: controller.signal,
        },
        encryptor,
      ),
      upload,
    ]);
    // Both finished, so the export is complete: a stop or the deadline
    // landing now doesn't discard it, and the fenced write refuses a lost
    // lease.
    const readyAt = new Date(clock());
    const expiresAt = new Date(
      readyAt.getTime() + ORG_TRANSCRIPT_EXPORT_RETENTION_DAYS * DAY_MS,
    );
    const written = await prisma.organizationTranscriptExport.updateMany({
      where: fenced(row, runId),
      data: {
        status: 'READY',
        readyAt,
        expiresAt,
        sessionCount: result.sessionCount,
        turnCount: result.turnCount,
        planCount: result.planCount,
        summaryCount: result.summaryCount,
        sizeBytes: BigInt(encryptor.plaintextBytes),
        objectKey,
        wrappedDataKey: key.wrappedDataKey,
        keyVersion: key.keyVersion,
        lockedBy: null,
        lastError: null,
        failureReason: null,
      },
    });
    if (written.count === 0) {
      await deleteQuietly(deps, objectKey);
      return 'lease_lost';
    }
    try {
      await deps.sendEmail({
        kind: 'ready',
        exportExternalId: row.externalId,
        organizationId: row.organizationId,
        requestedByUserId: row.requestedByUserId,
        sessionCount: result.sessionCount,
        expiresAt,
      });
    } catch (error) {
      logger.warn('Export ready email failed', safeErrorMeta(error));
    }
    return 'ready';
  } catch (caught) {
    const reason =
      controller.signal.aborted && controller.signal.reason instanceof Error
        ? controller.signal.reason
        : caught;
    // Neither the stored summary nor this log keeps the message, but the
    // name, code, stack frames, wrapped causes and connection error class
    // identify it.
    logger.warn('Export attempt failed', {
      ...safeErrorMeta(reason),
      database: classifyDatabaseAvailabilityError(reason),
      causes: errorCauses(reason),
      exportId: row.externalId,
      attempt: row.attempts,
    });
    // Stop whichever side is still running (the ZIP build or the upload) and
    // let the upload settle, so the partial object is deleted after its last
    // write and nothing keeps running into the next claim.
    if (!controller.signal.aborted)
      controller.abort(new Error('Export stopped'));
    await upload?.catch(() => undefined);
    // A stop puts the export back before deleting the partial object, so the
    // row is released inside the pod's grace period; the orphan sweep removes
    // an object the delete didn't reach. A second stop in a row spends the
    // attempt like any other failure, so an export that keeps being stopped
    // still runs out of attempts.
    if (
      reason instanceof ShutdownError &&
      !leaseLost &&
      row.lastError !== 'ShutdownError'
    ) {
      const outcome = await release(row, runId);
      if (uploaded) await deleteQuietly(deps, objectKey);
      return outcome;
    }
    if (uploaded) await deleteQuietly(deps, objectKey);
    if (leaseLost || reason instanceof LeaseLostError) return 'lease_lost';
    if (reason instanceof ExportPermanentError) {
      return await fail(
        row,
        runId,
        deps,
        reason.reason,
        safeErrorSummary(reason),
      );
    }
    if (reason instanceof DeadlineError) {
      // Narrowing the range is the remedy, so the last attempt reads as too large.
      return row.attempts >= EXPORT_MAX_ATTEMPTS
        ? await fail(row, runId, deps, 'too_large', 'DeadlineError')
        : await requeue(row, runId, 'DeadlineError', clock);
    }
    // Reading the stored transcripts failed after retries: "couldn't read
    // stored transcripts". Anything else (the upload, the bucket): "storage
    // unavailable".
    const readFailed =
      reason instanceof OrgTranscriptError &&
      reason.kind === 'storage_unavailable';
    return row.attempts >= EXPORT_MAX_ATTEMPTS
      ? await fail(
          row,
          runId,
          deps,
          readFailed ? 'unreadable' : 'storage_unavailable',
          safeErrorSummary(reason),
        )
      : await requeue(row, runId, safeErrorSummary(reason), clock);
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    deps.stop?.removeEventListener('abort', stop);
  }
}

async function deleteQuietly(
  deps: ExportWorkerDependencies,
  objectKey: string,
): Promise<void> {
  try {
    await deps.deleteObject(objectKey);
  } catch (error) {
    // The orphan sweep removes it later.
    logger.warn('Export object delete failed', safeErrorMeta(error));
  }
}

/**
 * Puts back an export whose worker was told to stop: queued for the next
 * run, with the claim's attempt given back, since the export didn't fail.
 */
async function release(
  row: ClaimedExport,
  runId: string,
): Promise<ProcessOutcome> {
  const result = await prisma.organizationTranscriptExport.updateMany({
    where: fenced(row, runId),
    data: {
      status: 'QUEUED',
      attempts: { decrement: 1 },
      lockedBy: null,
      lockedAt: null,
      lastHeartbeatAt: null,
      lastError: 'ShutdownError',
    },
  });
  return result.count === 0 ? 'lease_lost' : 'released';
}

async function requeue(
  row: ClaimedExport,
  runId: string,
  summary: string,
  clock: () => number,
): Promise<ProcessOutcome> {
  const result = await prisma.organizationTranscriptExport.updateMany({
    where: fenced(row, runId),
    data: {
      status: 'QUEUED',
      notBefore: new Date(clock() + backoff(row.attempts)),
      lockedBy: null,
      lockedAt: null,
      lastHeartbeatAt: null,
      lastError: summary,
    },
  });
  return result.count === 0 ? 'lease_lost' : 'requeued';
}

async function fail(
  row: ClaimedExport,
  runId: string,
  deps: ExportWorkerDependencies,
  reason: FailureReason,
  summary: string,
): Promise<ProcessOutcome> {
  const result = await prisma.organizationTranscriptExport.updateMany({
    where: fenced(row, runId),
    data: {
      status: 'FAILED',
      failureReason: reason,
      lockedBy: null,
      lastError: summary,
      wrappedDataKey: null,
    },
  });
  if (result.count === 0) return 'lease_lost';
  await sendFailureEmail(deps, {
    externalId: row.externalId,
    organizationId: row.organizationId,
    requestedByUserId: row.requestedByUserId,
    sessionCount: 0,
  });
  return 'failed';
}

async function sendFailureEmail(
  deps: ExportWorkerDependencies,
  row: {
    externalId: string;
    organizationId: number;
    requestedByUserId: number | null;
    sessionCount: number | null;
  },
): Promise<void> {
  try {
    await deps.sendEmail({
      kind: 'failed',
      exportExternalId: row.externalId,
      organizationId: row.organizationId,
      requestedByUserId: row.requestedByUserId,
      sessionCount: row.sessionCount ?? 0,
      expiresAt: null,
    });
  } catch (error) {
    logger.warn('Export failure email failed', safeErrorMeta(error));
  }
}

export interface SweepResult {
  orgDeleted: number;
  expired: number;
  objectsDeleted: number;
  orphansDeleted: number;
}

/**
 * Expiry and deletion, run each pass before claiming (and while claiming is
 * disabled). Order per row: status and wrapped key cleared in one write (the
 * object is unreadable from then on), object deleted, `objectKey` cleared. A
 * terminal row that still has an `objectKey` is retried next run.
 */
export async function sweepExports(
  now: Date,
  deps: ExportWorkerDependencies,
  options: { orphanSweep: boolean },
): Promise<SweepResult> {
  // Exports of a soft-deleted org; fencing stops a run working on one.
  const orgDeleted = await prisma.organizationTranscriptExport.updateMany({
    where: {
      status: { not: 'DELETED' },
      organization: { deletedAt: { not: null } },
    },
    data: { status: 'DELETED', wrappedDataKey: null, lockedBy: null },
  });
  const expired = await prisma.organizationTranscriptExport.updateMany({
    where: { status: 'READY', expiresAt: { lte: now } },
    data: { status: 'EXPIRED', wrappedDataKey: null },
  });
  let objectsDeleted = 0;
  const pending = await prisma.organizationTranscriptExport.findMany({
    where: {
      status: { in: ['EXPIRED', 'DELETED', 'FAILED'] },
      objectKey: { not: null },
    },
    select: { id: true, objectKey: true },
    take: 200,
  });
  for (const row of pending) {
    if (row.objectKey === null) continue;
    try {
      await deps.deleteObject(row.objectKey);
      await prisma.organizationTranscriptExport.updateMany({
        where: { id: row.id, objectKey: row.objectKey },
        data: { objectKey: null, wrappedDataKey: null },
      });
      objectsDeleted += 1;
    } catch (error) {
      logger.warn('Export object delete failed', safeErrorMeta(error));
    }
  }
  const orphansDeleted = options.orphanSweep
    ? await sweepOrphanObjects(now, deps)
    : 0;
  return {
    orgDeleted: orgDeleted.count,
    expired: expired.count,
    objectsDeleted,
    orphansDeleted,
  };
}

/**
 * Deletes every export object older than an hour that is neither a `READY`
 * row's `objectKey` nor a `RUNNING` row's current attempt key: a crashed
 * attempt's leftovers (even of an export that later succeeded) and objects of
 * rows removed by cascade.
 */
async function sweepOrphanObjects(
  now: Date,
  deps: ExportWorkerDependencies,
): Promise<number> {
  const objects = await deps.listObjects();
  const [ready, running] = await Promise.all([
    prisma.organizationTranscriptExport.findMany({
      where: { status: 'READY', objectKey: { not: null } },
      select: { objectKey: true },
    }),
    prisma.organizationTranscriptExport.findMany({
      where: { status: 'RUNNING' },
      select: {
        externalId: true,
        attempts: true,
        organization: { select: { externalId: true } },
      },
    }),
  ]);
  const keep = new Set<string>([
    ...ready.flatMap((row) => (row.objectKey === null ? [] : [row.objectKey])),
    ...running.map((row) =>
      transcriptExportObjectKey(
        row.organization.externalId,
        row.externalId,
        row.attempts,
      ),
    ),
  ]);
  let deleted = 0;
  for (const object of objects) {
    if (keep.has(object.objectKey)) continue;
    if (
      object.updatedAt !== null &&
      now.getTime() - object.updatedAt.getTime() < ORPHAN_MIN_AGE_MS
    ) {
      continue;
    }
    try {
      await deps.deleteObject(object.objectKey);
      deleted += 1;
    } catch (error) {
      logger.warn('Orphan export object delete failed', safeErrorMeta(error));
    }
  }
  return deleted;
}

/** Age of the oldest due `QUEUED` export, for alerting on head-of-line blocking. */
export async function oldestQueuedAgeMs(now: Date): Promise<number | null> {
  const oldest = await prisma.organizationTranscriptExport.findFirst({
    where: { status: 'QUEUED' },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  return oldest === null ? null : now.getTime() - oldest.createdAt.getTime();
}

export function newExportRunId(): string {
  return `transcript-export:${randomUUID()}`;
}

/** Reclaimed rows that ran out of attempts get their failure email. */
export async function notifyReclaimedFailures(
  deps: ExportWorkerDependencies,
  rows: Awaited<ReturnType<typeof reclaimStaleExports>>,
): Promise<void> {
  for (const row of rows) {
    await sendFailureEmail(deps, {
      externalId: row.external_id,
      organizationId: row.organization_id,
      requestedByUserId: row.requested_by_user_id,
      sessionCount: row.session_count,
    });
  }
}
