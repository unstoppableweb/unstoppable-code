// ---------------------------------------------------------------------------
// The pending automatic branch rename of one worktree repository (REG-3022
// C8). Server-only, pure, plus the two locked writes the worktree store makes
// on a label edit and on an observed checkout.
//
// The record lives in `cloud_worktree_repositories.pending_branch_rename`
// (`CloudWorktreePendingBranchRenameV1`). It is bounded: one per repository,
// a name of at most `BRANCH_RENAME_NAME_MAX_LENGTH` characters, at most
// `BRANCH_RENAME_MAX_ATTEMPTS` counted failures, one collision retry, and an
// expiry `BRANCH_RENAME_EXPIRY_MS` after it was requested.
//
// Idempotency (Core `git/branch`): the key of the first dispatch is
// `rename:<repository externalId>:<titleGeneration>`; every later dispatch
// that needs a fresh key (a collision suffix changes the body, a lease
// conflict may have spent the key, an unknown outcome spent it) bumps the
// persisted `sequence`, giving `rename:<…>:<titleGeneration>:<sequence>`. A
// key is never sent with a different body. The dispatch is recorded as
// `inFlight` before Core is called, so a lost answer replays the same key and
// body, and an unknown outcome is reconciled from `git/status` before any
// new key.
//
// Parsers read persisted JSON and fail closed: anything the writer did not
// produce is `'unreadable'`, which never dispatches.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { sanitizeBranchName } from '@canopy/protocol/worktree-branch-names';
import { Prisma } from '../../../generated/client';
import {
  isCoreGitBranchName,
  isGitBranchName,
} from './cloud-worktree-contracts';

/** The longest name an automatic rename may give a branch, suffix included. */
export const BRANCH_RENAME_NAME_MAX_LENGTH = 60;
/** Counted failures (busy, unknown, transient) before the request is dropped. */
export const BRANCH_RENAME_MAX_ATTEMPTS = 5;
/** The collision retry's suffix: `<name>-<4 lowercase alphanumerics>`. */
export const BRANCH_RENAME_SUFFIX_LENGTH = 4;
/** A request still pending this long after it was made is dropped. */
export const BRANCH_RENAME_EXPIRY_MS = 24 * 60 * 60_000;
/**
 * Past this, even a request whose dispatch may have run ends without its
 * final read (a sandbox asleep that long); the next verification records
 * whatever landed.
 */
export const BRANCH_RENAME_HARD_CEILING_MS = 2 * BRANCH_RENAME_EXPIRY_MS;
/** The most consecutive busy answers the record counts (for its backoff). */
const MAX_BUSY = 1_000;
/** The wait before a sweep retries after the n-th counted failure. */
const BACKOFF_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  20 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
];
/** The wait while Core's git network gate is off (not a counted failure). */
export const BRANCH_RENAME_GATE_WAIT_MS = 15 * 60_000;

const SUFFIX = new RegExp(`^[a-z0-9]{${BRANCH_RENAME_SUFFIX_LENGTH}}$`);
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The dispatch recorded before Core is called, until its outcome is known. */
export interface BranchRenameInFlightV1 {
  /** The Core idempotency key, sent with exactly this body. */
  readonly key: string;
  /** The branch name asked for (suffix included). */
  readonly name: string;
  readonly expectedBranch: string;
  readonly expectedHeadSha: string;
  /** The sandbox's own mount (`coreRepoId`), never the template mount. */
  readonly repoId: string;
  readonly sandboxId: string;
  readonly sessionId: string;
  /** Core's operation id once it answered; null until then. */
  readonly operationId: string | null;
  /**
   * The key is spent with no proof of what ran
   * (`GIT_OPERATION_OUTCOME_UNKNOWN`): read `git/status` before a new key.
   */
  readonly outcomeUnknown: boolean;
  readonly recordedAt: string;
}

export interface CloudWorktreePendingBranchRenameV1 {
  readonly version: 1;
  /** The derived name, without any collision suffix. */
  readonly name: string;
  /** The root chat's naming generation that requested it. */
  readonly titleGeneration: number;
  readonly attempts: number;
  /**
   * Consecutive busy answers a sweep met (a turn still running): never an
   * attempt, only the index of its growing wait. Reset by any other outcome.
   */
  readonly busy: number;
  /** The last Core code an attempt met, for diagnostics. */
  readonly lastCode: string | null;
  readonly requestedAt: string;
  /**
   * A sweep waits until then, and so does every turn end but the request's
   * first (`turnEndAttempted`).
   */
  readonly nextAttemptAt: string;
  /**
   * A turn end already made its one attempt past the backoff (FR-2): every
   * viewer of a turn sees its finish frame, and a reload sees it again, so
   * later ones wait for `nextAttemptAt` like a sweep.
   */
  readonly turnEndAttempted: boolean;
  /** The idempotency sub-attempt: bumped whenever a fresh key is needed. */
  readonly sequence: number;
  /** Set once by the one collision retry. */
  readonly suffix: string | null;
  readonly inFlight: BranchRenameInFlightV1 | null;
  /**
   * A label edit cancelled the request while a dispatch was in flight: only
   * that dispatch is reconciled, nothing new is sent.
   */
  readonly cancelled: boolean;
  /** Additive: the manual label edit's durable cancellation timestamp. */
  readonly cancelledAt?: string;
}

const isoTimestamp = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value));

const nameSchema = z
  .string()
  .max(BRANCH_RENAME_NAME_MAX_LENGTH)
  .refine((value) => isGitBranchName(value));

const inFlightSchema = z.strictObject({
  key: identifier,
  name: nameSchema,
  expectedBranch: z.string().refine((value) => isCoreGitBranchName(value)),
  expectedHeadSha: z.string().regex(COMMIT_SHA),
  repoId: identifier,
  sandboxId: identifier,
  sessionId: identifier,
  operationId: identifier.nullable(),
  outcomeUnknown: z.boolean(),
  recordedAt: isoTimestamp,
});

const recordSchema = z.strictObject({
  version: z.literal(1),
  name: nameSchema,
  titleGeneration: z.number().int().min(0),
  attempts: z.number().int().min(0).max(BRANCH_RENAME_MAX_ATTEMPTS),
  // Additive: a record written before the field reads as 0.
  busy: z.number().int().min(0).max(MAX_BUSY).default(0),
  lastCode: z.string().max(64).nullable(),
  requestedAt: isoTimestamp,
  nextAttemptAt: isoTimestamp,
  // Additive: a record written before the field reads as not attempted.
  turnEndAttempted: z.boolean().default(false),
  sequence: z.number().int().min(0),
  suffix: z.string().regex(SUFFIX).nullable(),
  inFlight: inFlightSchema.nullable(),
  cancelled: z.boolean(),
  cancelledAt: isoTimestamp.optional(),
});

/** Terminal state, retained even when no request existed at the label edit. */
const cancellationSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('cancelled'),
  cancelledAt: isoTimestamp,
});

export function branchRenameCancellationJson(
  cancelledAt: string,
): Prisma.InputJsonObject {
  return cancellationSchema.parse({
    version: 1,
    kind: 'cancelled',
    cancelledAt,
  });
}

/**
 * Reads the column: null when no rename is pending (including a terminal
 * cancellation), `'unreadable'` for
 * anything this module did not write (it never dispatches).
 */
export function readPendingBranchRename(
  value: unknown,
): CloudWorktreePendingBranchRenameV1 | 'unreadable' | null {
  if (value === null || value === undefined) return null;
  // A terminal cancellation has no pending work, but the non-null column
  // continues to fence request publication after unlocked model inference.
  if (cancellationSchema.safeParse(value).success) return null;
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : 'unreadable';
}

/** The persisted JSON; validated so a bad write throws instead of landing. */
export function pendingBranchRenameJson(
  record: CloudWorktreePendingBranchRenameV1,
): Prisma.InputJsonObject {
  const parsed = recordSchema.parse(record);
  return {
    ...parsed,
    inFlight: parsed.inFlight === null ? null : { ...parsed.inFlight },
  };
}

/** A new request for `name`, due at once. */
export function newPendingBranchRename(input: {
  readonly name: string;
  readonly titleGeneration: number;
  readonly now: Date;
}): CloudWorktreePendingBranchRenameV1 {
  const at = input.now.toISOString();
  return {
    version: 1,
    name: input.name,
    titleGeneration: input.titleGeneration,
    attempts: 0,
    busy: 0,
    lastCode: null,
    requestedAt: at,
    nextAttemptAt: at,
    turnEndAttempted: false,
    sequence: 0,
    suffix: null,
    inFlight: null,
    cancelled: false,
  };
}

function trimToLength(name: string, maxLength: number): string {
  return name.slice(0, maxLength).replace(/[-./]+$/, '');
}

/**
 * The branch name a model suggestion becomes: the shared sanitizer (verbatim,
 * so `/` survives), cut to `BRANCH_RENAME_NAME_MAX_LENGTH`, and only if it is
 * a branch name web would choose (`isGitBranchName`). Null when nothing
 * usable remains.
 */
export function deriveBranchRenameName(raw: string): string | null {
  const sanitized = sanitizeBranchName(raw);
  if (sanitized === null) return null;
  const name = trimToLength(sanitized, BRANCH_RENAME_NAME_MAX_LENGTH);
  return name.length > 0 && isGitBranchName(name) ? name : null;
}

/**
 * The name the next dispatch asks for: the derived name, or after a collision
 * the name cut to fit with its suffix. Null when that is not a valid name.
 */
export function branchRenameTarget(
  record: Pick<CloudWorktreePendingBranchRenameV1, 'name' | 'suffix'>,
): string | null {
  if (record.suffix === null) return record.name;
  const stem = trimToLength(
    record.name,
    BRANCH_RENAME_NAME_MAX_LENGTH - BRANCH_RENAME_SUFFIX_LENGTH - 1,
  );
  const name = `${stem}-${record.suffix}`;
  return stem.length > 0 && isGitBranchName(name) ? name : null;
}

/**
 * `rename:<repository externalId>:<titleGeneration>` for the first dispatch,
 * then `…:<sequence>` for every fresh key after it.
 */
export function branchRenameIdempotencyKey(
  repositoryExternalId: string,
  titleGeneration: number,
  sequence: number,
): string {
  const base = `rename:${repositoryExternalId}:${titleGeneration}`;
  return sequence === 0 ? base : `${base}:${sequence}`;
}

/** One more busy answer, bounded. */
export function nextBusyCount(busy: number): number {
  return Math.min(MAX_BUSY, busy + 1);
}

/** The sweep's wait after `attempts` counted failures (or busy answers). */
export function branchRenameBackoffMs(attempts: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
}

/** Whether a column value may have a dispatch in flight (unreadable: maybe). */
export function branchRenameMayBeInFlight(value: unknown): boolean {
  const record = readPendingBranchRename(value);
  return (
    record === 'unreadable' || (record !== null && record.inFlight !== null)
  );
}

// ---------------------------------------------------------------------------
// The store's writes
// ---------------------------------------------------------------------------

/**
 * A label edit leaves a durable terminal cancellation, unless a dispatch is
 * in flight, which stays to be reconciled (a rename Core may have made must
 * still be recorded) but sends nothing new.
 */
function cancelled(
  value: unknown,
  cancelledAt: string,
): Prisma.InputJsonObject {
  const record = readPendingBranchRename(value);
  if (record === null || record === 'unreadable' || record.inFlight === null) {
    return branchRenameCancellationJson(cancelledAt);
  }
  return pendingBranchRenameJson({ ...record, cancelled: true, cancelledAt });
}

/**
 * Caller holds the project lock and then the worktree lock, and calls this
 * for a label edit that changes the label (the same text again is no edit).
 * It cancels the worktree's automatic branch renames: the label is the
 * user's name for the worktree, and automatic naming stops guessing once
 * they chose one. The branch itself is not touched.
 */
export async function cancelPendingBranchRenamesLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
): Promise<void> {
  const repositories = await tx.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: worktreeId },
    select: { id: true, pendingBranchRename: true },
  });
  const cancelledAt = new Date().toISOString();
  for (const repository of repositories) {
    await tx.cloudWorktreeRepository.updateMany({
      where: { id: repository.id, cloudWorktreeId: worktreeId },
      data: {
        pendingBranchRename: cancelled(
          repository.pendingBranchRename,
          cancelledAt,
        ),
      },
    });
  }
}

/**
 * The extra columns an observed checkout writes for a branch someone changed
 * by hand: a sample on another branch than the recorded one, with no
 * automatic rename in flight, locks automatic naming (`user-renamed`) and
 * drops its request. A detached HEAD is no observation of a name.
 */
export function observedBranchChangeData(
  repository: {
    readonly branchName: string;
    readonly branchNameLockedReason: string | null;
    readonly pendingBranchRename: unknown;
  },
  observedBranch: string | null,
): {
  readonly branchNameLockedReason?: string;
  readonly pendingBranchRename?: typeof Prisma.DbNull;
} {
  if (
    observedBranch === null ||
    observedBranch === repository.branchName ||
    branchRenameMayBeInFlight(repository.pendingBranchRename)
  ) {
    return {};
  }
  return {
    ...(repository.branchNameLockedReason === null
      ? { branchNameLockedReason: 'user-renamed' }
      : {}),
    pendingBranchRename: Prisma.DbNull,
  };
}
