// ---------------------------------------------------------------------------
// Deletion marks of a live worktree's retired Core resources (REG-3022 C5,
// R69). Server-only, pure.
//
// A worktree keeps every Core sandbox and git session it no longer uses in
// its retired lists (`retiredCoreSandboxIds`, `retiredCoreSessionIds`) until
// its purge. The sweep deletes them earlier, while the worktree is live, and
// a mark makes that safe: it is taken under the worktree lock before the Core
// delete, and every path that could adopt a retired id back (the sandbox
// recording, the git-session publication and a rebuild's cutover) refuses an
// id that carries one. A deleted id stays marked, so it is never adopted
// again; the record is bounded (`MAX_RETIRED_CLEANUP_MARKS`): only once it is
// full is the oldest `deleted` mark dropped, an id that left every retired
// list. A mark on an id still retired (`deleting`, `failed`,
// `deleted-retained`) is never dropped.
//
// The marks live in the row's existing `provisioning_progress` JSON, under
// `retiredCleanup` (an additive field next to `unprovenSandboxIds`, the other
// cleanup record kept there); every provisioning write carries it forward.
//
// Each mark ends truthfully:
// - `deleting`: taken, its Core delete is in flight (or its worker died; it
//   is due again once `nextAttemptAt` passes);
// - `failed`: the delete failed or did not complete; retried on a growing
//   backoff until `RETIRED_CLEANUP_MAX_ATTEMPTS`, then final (`nextAttemptAt`
//   null) and left in the retired list for the purge;
// - `deleted`: Core confirmed it gone; the id left the retired list (due
//   again only if it is ever retired again);
// - `deleted-retained`: Core confirmed it gone, but the id stays retired for
//   the purge (its ref journal was unreadable, or the worktree was tombstoned
//   meanwhile): never due again, never deleted again by the sweep.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import type { Prisma } from '../../../generated/client';

/** The most Core deletes one retired resource gets before it is final. */
export const RETIRED_CLEANUP_MAX_ATTEMPTS = 6;

/** A mark whose delete never answered (the worker died) is due again after this. */
export const RETIRED_CLEANUP_STALE_MS = 10 * 60_000;

/**
 * The most marks a row keeps. Retired resources grow only with explicit
 * retries and rebuilds; past this, the oldest `deleted` mark makes room, and
 * with none to drop no new delete is marked (the purge still owns the rest).
 */
export const MAX_RETIRED_CLEANUP_MARKS = 64;

/** The wait after the n-th unsuccessful attempt (n = 1…MAX-1). */
const RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
];

export const RETIRED_RESOURCE_KINDS = ['sandbox', 'session'] as const;
export type RetiredResourceKind = (typeof RETIRED_RESOURCE_KINDS)[number];

export const RETIRED_CLEANUP_STATUSES = [
  'deleting',
  'failed',
  'deleted',
  'deleted-retained',
] as const;
export type RetiredCleanupStatus = (typeof RETIRED_CLEANUP_STATUSES)[number];

export interface RetiredResource {
  readonly kind: RetiredResourceKind;
  readonly id: string;
}

export interface RetiredCleanupMarkV1 extends RetiredResource {
  readonly status: RetiredCleanupStatus;
  /**
   * Core deletes dispatched and answered for this resource. A mark never
   * dispatched (the pass ran out of time, or its worker died before the
   * delete) counts nothing: only a recorded outcome moves it.
   */
  readonly attempts: number;
  /** When the current (last) attempt was marked. */
  readonly markedAt: string;
  /** When it is due again; null once final (deleted, or a final `failed`). */
  readonly nextAttemptAt: string | null;
  /** A short token: why the last attempt did not delete it. */
  readonly reason: string | null;
}

/** `provisioning_progress.retiredCleanup`. */
export interface RetiredCleanupV1 {
  readonly version: 1;
  readonly marks: readonly RetiredCleanupMarkV1[];
}

/**
 * A mark taken for one attempt: the attempt number its recorded outcome will
 * count as, and when it was marked (the fence a later re-mark moves).
 */
export interface RetiredResourceMarking {
  readonly cleanup: RetiredCleanupV1;
  readonly attempt: number;
  readonly markedAt: string;
}

/** One attempt's outcome, as the sweep classified Core's answer. */
export type RetiredCleanupAttempt =
  /** Core deleted it, or answered that it does not exist. */
  | { readonly kind: 'deleted' }
  /** An outage, a refusal or a delete Core did not complete. */
  | { readonly kind: 'failed'; readonly reason: string };

const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;

const isoTimestamp = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

const markSchema = z
  .strictObject({
    kind: z.enum(RETIRED_RESOURCE_KINDS),
    id: z.string().regex(RESOURCE_ID),
    status: z.enum(RETIRED_CLEANUP_STATUSES),
    attempts: z.number().int().min(0),
    markedAt: isoTimestamp,
    nextAttemptAt: isoTimestamp.nullable(),
    reason: z.string().regex(REASON).nullable(),
  })
  .refine(
    (mark) =>
      (mark.status !== 'deleted' && mark.status !== 'deleted-retained') ||
      mark.nextAttemptAt === null,
    { message: 'a deleted resource is never due again' },
  )
  .refine((mark) => mark.status !== 'deleting' || mark.nextAttemptAt !== null, {
    message: 'a delete in flight is due again once it is stale',
  });

const cleanupSchema = z.strictObject({
  version: z.literal(1),
  marks: z.array(markSchema).max(MAX_RETIRED_CLEANUP_MARKS),
});

/** What the row's progress holds: no marks yet, the marks, or unreadable. */
export type RetiredCleanupRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'marks'; readonly cleanup: RetiredCleanupV1 }
  | { readonly kind: 'unreadable' };

function progressObject(
  progress: Prisma.JsonValue | null,
): Prisma.JsonObject | null {
  if (typeof progress !== 'object' || progress === null) return null;
  if (Array.isArray(progress)) return null;
  return progress;
}

/** Reads the marks a row's `provisioningProgress` keeps. Fails closed. */
export function readRetiredCleanup(progress: unknown): RetiredCleanupRead {
  if (
    typeof progress !== 'object' ||
    progress === null ||
    Array.isArray(progress)
  ) {
    return { kind: 'none' };
  }
  const stored: unknown = Reflect.get(progress, 'retiredCleanup');
  if (stored === undefined || stored === null) return { kind: 'none' };
  const parsed = cleanupSchema.safeParse(stored);
  return parsed.success
    ? { kind: 'marks', cleanup: parsed.data }
    : { kind: 'unreadable' };
}

/** The progress JSON with its marks replaced; every other field is kept. */
export function withRetiredCleanup(
  progress: Prisma.JsonValue | null,
  cleanup: RetiredCleanupV1,
): Prisma.InputJsonObject {
  return {
    ...progressObject(progress),
    retiredCleanup: {
      version: cleanup.version,
      marks: cleanup.marks.map((mark) => ({ ...mark })),
    },
  };
}

function markOf(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
): RetiredCleanupMarkV1 | undefined {
  return cleanup.marks.find(
    (mark) => mark.kind === resource.kind && mark.id === resource.id,
  );
}

/**
 * Whether an id must never be adopted back: it carries a mark. With marks
 * that cannot be read, every retired id counts as marked (fail closed): only
 * a retired id is ever adopted back, and none is while the record is unsure.
 */
export function retiredResourceMarked(
  row: {
    readonly provisioningProgress: unknown;
    readonly retiredCoreSandboxIds: readonly string[];
    readonly retiredCoreSessionIds: readonly string[];
  },
  resource: RetiredResource,
): boolean {
  const read = readRetiredCleanup(row.provisioningProgress);
  if (read.kind === 'none') return false;
  if (read.kind === 'unreadable') {
    return (
      resource.kind === 'sandbox'
        ? row.retiredCoreSandboxIds
        : row.retiredCoreSessionIds
    ).includes(resource.id);
  }
  return markOf(read.cleanup, resource) !== undefined;
}

/**
 * Whether a retired resource may be marked for a delete at `now`: never
 * marked, or marked and due again (a stale delete in flight, a failure whose
 * backoff passed, or a deleted id that was retired again). A final failure,
 * or a deleted id the retired list keeps for the purge, never is.
 */
export function retiredResourceDue(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
  now: Date,
): boolean {
  if (!RESOURCE_ID.test(resource.id)) return false;
  const mark = markOf(cleanup, resource);
  if (mark === undefined || mark.status === 'deleted') return true;
  if (mark.status === 'deleted-retained') return false;
  return (
    mark.nextAttemptAt !== null &&
    Date.parse(mark.nextAttemptAt) <= now.getTime()
  );
}

/**
 * Marks a resource `deleting` for one more attempt (the intent recorded
 * before its Core delete). Null when no room is left for a new mark.
 */
export function markRetiredResource(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
  now: Date,
): RetiredResourceMarking | null {
  const existing = markOf(cleanup, resource);
  let others = cleanup.marks.filter((mark) => mark !== existing);
  if (existing === undefined && others.length >= MAX_RETIRED_CLEANUP_MARKS) {
    const oldestDeleted = others.find((mark) => mark.status === 'deleted');
    if (oldestDeleted === undefined) return null;
    others = others.filter((mark) => mark !== oldestDeleted);
  }
  // A deleted id retired again starts a fresh count. Marking counts nothing:
  // only the recorded outcome of a dispatched delete does.
  const attempts =
    existing === undefined || existing.status === 'deleted'
      ? 0
      : existing.attempts;
  const markedAt = now.toISOString();
  const mark: RetiredCleanupMarkV1 = {
    kind: resource.kind,
    id: resource.id,
    status: 'deleting',
    attempts,
    markedAt,
    nextAttemptAt: new Date(
      now.getTime() + RETIRED_CLEANUP_STALE_MS,
    ).toISOString(),
    reason: null,
  };
  return {
    cleanup: { version: 1, marks: [...others, mark] },
    attempt: attempts + 1,
    markedAt,
  };
}

function retryAfter(attempts: number, now: Date): string | null {
  if (attempts >= RETIRED_CLEANUP_MAX_ATTEMPTS) return null;
  const delay =
    RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1] ??
    RETRY_DELAYS_MS[0];
  return new Date(now.getTime() + delay).toISOString();
}

/**
 * Records the outcome of the dispatched attempt the caller marked, counting
 * it. Null when that mark is no longer the caller's (a later sweep re-marked
 * it after it went stale, or it already ended): the newer attempt records its
 * own outcome. `retained`: the deleted id stays in the retired list for the
 * purge.
 */
export function recordRetiredResourceAttempt(
  cleanup: RetiredCleanupV1,
  resource: RetiredResource,
  fence: { readonly attempt: number; readonly markedAt: string },
  outcome: RetiredCleanupAttempt,
  now: Date,
  options: { readonly retained?: boolean } = {},
): RetiredCleanupV1 | null {
  const found = markOf(cleanup, resource);
  if (
    found === undefined ||
    found.status !== 'deleting' ||
    found.markedAt !== fence.markedAt ||
    found.attempts + 1 !== fence.attempt
  ) {
    return null;
  }
  const existing: RetiredCleanupMarkV1 = { ...found, attempts: fence.attempt };
  const next: RetiredCleanupMarkV1 =
    outcome.kind === 'deleted'
      ? {
          ...existing,
          status: options.retained === true ? 'deleted-retained' : 'deleted',
          nextAttemptAt: null,
          reason: null,
        }
      : {
          ...existing,
          status: 'failed',
          nextAttemptAt: retryAfter(existing.attempts, now),
          reason: REASON.test(outcome.reason) ? outcome.reason : 'error',
        };
  return {
    version: 1,
    marks: cleanup.marks.map((mark) => (mark === found ? next : mark)),
  };
}

/** The marks a row without any starts from. */
export const EMPTY_RETIRED_CLEANUP: RetiredCleanupV1 = {
  version: 1,
  marks: [],
};
