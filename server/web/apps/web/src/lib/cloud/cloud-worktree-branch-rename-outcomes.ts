// ---------------------------------------------------------------------------
// The outcomes and writes of one automatic branch rename attempt (REG-3022
// C8). Server-only. Split out of `cloud-worktree-branch-rename.ts`, which
// owns the request, the attempt's steps and its one Core mutation; this
// module maps a Core answer to the request's next state and applies it under
// the project and worktree locks, only over the record the attempt read.
// ---------------------------------------------------------------------------

import { stableStringify } from '@canopy/protocol/plans';
import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type { CoreGitOperation } from '@/lib/agentic-core/types';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  BRANCH_RENAME_GATE_WAIT_MS,
  BRANCH_RENAME_MAX_ATTEMPTS,
  branchRenameBackoffMs,
  branchRenameCancellationJson,
  nextBusyCount,
  pendingBranchRenameJson,
  readPendingBranchRename,
  type BranchRenameInFlightV1,
  type CloudWorktreePendingBranchRenameV1,
} from './cloud-worktree-branch-rename-record';
import { isCoreGitBranchName } from './cloud-worktree-contracts';
import {
  lockCloudWorktree,
  WORKTREE_ROW_INCLUDE,
} from './cloud-worktree-store';

const log = loggerFor('cloud-worktree-branch-rename');

export const NETWORK_GATE_CODE = 'SANDBOX_GIT_NETWORK_OPERATIONS_DISABLED';
export const OUTCOME_UNKNOWN_CODE = 'GIT_OPERATION_OUTCOME_UNKNOWN';
/** The sandbox sleeps (or is going to): wait, never wake, never count. */
export const ASLEEP_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
]);
/**
 * Core's busy barriers (a running turn's lease, an unconfirmed git child,
 * credential cleanup): retry later on a fresh key, since a turn's lease
 * spends the key it refused.
 */
export const BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
]);
/** Core's `retryAfterMs` cap, and the wait used when it gave none. */
const MAX_RETRY_AFTER_MS = 5_000;
const DEFAULT_RETRY_AFTER_MS = 2_000;
/** A turn end waits out a busy answer only with this much left after it. */
const MIN_DISPATCH_TIME_MS = 3_000;
/** Lifecycle refusals that say "not now", not "failed". */
export const NOT_NOW_CODES: ReadonlySet<string> = new Set([
  ...ASLEEP_CODES,
  NETWORK_GATE_CODE,
  'SANDBOX_NOT_READY_FOR_GIT_OPERATION',
  'SANDBOX_RECOVERY_NEEDED',
  'SANDBOX_PROVIDER_GENERATION_MISMATCH',
  'GIT_REPOSITORY_NOT_READY',
]);

/** The only Core routes the rename may reach: no start, mint, fork or wake. */
export type CloudWorktreeBranchRenameCore = Pick<
  CoreFacade,
  | 'getSessionGitStatus'
  | 'postSessionGitBranchRename'
  | 'getSessionGitOperation'
>;

export interface CloudWorktreeBranchRenameDependencies {
  readonly core: CloudWorktreeBranchRenameCore;
  /** The model's raw branch-name suggestion for a task description. */
  readonly suggestBranchName: (prompt: string) => Promise<string>;
  readonly now: () => Date;
  /** Four lowercase alphanumerics for the collision retry. */
  readonly randomSuffix: () => string;
  /** Waits out Core's busy hint at a turn's end. */
  readonly sleep: (ms: number) => Promise<void>;
}

export const ROW_INCLUDE = {
  ...WORKTREE_ROW_INCLUDE,
  cloudWorkspace: {
    select: {
      accountId: true,
      archivedAt: true,
      purgedAt: true,
      account: { select: { userId: true } },
    },
  },
} as const satisfies Prisma.CloudWorktreeInclude;

export type RenameWorktreeRow = Prisma.CloudWorktreeGetPayload<{
  include: typeof ROW_INCLUDE;
}>;
export type RenameRepositoryRow = RenameWorktreeRow['repositories'][number];

/** Facts an attempt step reads, unlocked; every write re-checks them. */
export interface RenameSnapshot {
  readonly worktreeId: number;
  readonly workspaceId: number;
  readonly userId: number;
  readonly coreAccountId: string;
  readonly row: RenameWorktreeRow;
  readonly repository: RenameRepositoryRow;
  readonly record: CloudWorktreePendingBranchRenameV1 | 'unreadable' | null;
  /** The stored record this attempt acts on, canonical: every write's CAS. */
  readonly expected: string;
}

export interface RenameRun {
  readonly deps: CloudWorktreeBranchRenameDependencies;
  readonly deadlineMs: number;
  /**
   * A turn just ended: the backoff does not apply to the request's first
   * turn-end attempt (`turnEndAttempted`, FR-2), and a busy answer is waited
   * out once before it counts. A sweep's busy answer never counts: the turn
   * it met is still running (R80).
   */
  readonly ignoreBackoff: boolean;
  /**
   * The repositories (by id) whose busy answer this attempt already waited
   * out once; all of them share the attempt's one deadline.
   */
  readonly busyWaited: Set<number>;
}

/** What one step decided; `continue` re-reads and steps again. */
export type StepOutcome =
  | 'continue'
  | 'idle'
  | 'renamed'
  | 'locked'
  | 'dropped'
  | 'pending'
  | 'waiting'
  | 'not-due';

/** The snapshot once `record` is what this attempt stored. */
export function withStored(
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
): RenameSnapshot {
  return {
    ...snapshot,
    record,
    expected: stableStringify(pendingBranchRenameJson(record)),
  };
}

export function codeOf(error: unknown): string {
  if (error instanceof CoreApiError) {
    return (error.code ?? `HTTP_${error.status}`).slice(0, 64);
  }
  return 'NETWORK';
}

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

export async function applyOperation(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
  operation: CoreGitOperation,
): Promise<StepOutcome> {
  if (
    operation.type !== 'BRANCH_RENAME' ||
    operation.repoId !== inFlight.repoId
  ) {
    log.error('cloud worktree branch rename answered another operation', {
      worktreeId: snapshot.worktreeId,
      operationId: operation.id,
    });
    return markUnknown(
      run,
      snapshot,
      record,
      inFlight,
      operation.id,
      'GIT_RESULT_INVALID',
    );
  }
  switch (operation.status) {
    case 'QUEUED':
    case 'STARTING':
    case 'RUNNING':
      return write(run, snapshot, {
        record: {
          ...record,
          inFlight: { ...inFlight, operationId: operation.id },
        },
        outcome: 'pending',
      });
    case 'SUCCEEDED':
      return applyResult(run, snapshot, record, inFlight, operation);
    case 'TIMED_OUT':
      return markUnknown(
        run,
        snapshot,
        record,
        inFlight,
        operation.id,
        OUTCOME_UNKNOWN_CODE,
      );
    case 'FAILED':
    case 'CANCELLED':
      return applyFailure(run, snapshot, record, inFlight, operation);
  }
}

async function applyResult(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
  operation: CoreGitOperation,
): Promise<StepOutcome> {
  const { result } = operation;
  if (result?.type !== 'BRANCH_RENAME') {
    return markUnknown(
      run,
      snapshot,
      record,
      inFlight,
      operation.id,
      'GIT_RESULT_INVALID',
    );
  }
  switch (result.outcome) {
    case 'RENAMED':
      return recordRenamed(run, snapshot, record, result.branch, true);
    case 'UNCHANGED':
      return recordRenamed(run, snapshot, record, result.branch, false);
    case 'SKIPPED_PUBLISHED':
      return lockAndDrop(run, snapshot, record, 'pushed');
  }
}

async function applyFailure(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
  operation: CoreGitOperation,
): Promise<StepOutcome> {
  const code = operation.error?.code ?? `GIT_OPERATION_${operation.status}`;
  if (BUSY_CODES.has(code)) {
    // Stored on the receipt: the key is spent; no wait hint rides along.
    return busy(run, snapshot, record, code, DEFAULT_RETRY_AFTER_MS);
  }
  switch (code) {
    case 'GIT_BRANCH_EXISTS':
      return collide(run, snapshot, record, code);
    case 'GIT_BRANCH_MISMATCH': {
      // The branch is not the one the rename expected. Already ours: a
      // dispatch that ran is recorded. Anything else: changed by hand.
      const actual = operation.error?.details.actual_branch ?? null;
      return actual === inFlight.name
        ? recordRenamed(run, snapshot, record, actual, true)
        : lockAndDrop(run, snapshot, record, 'user-renamed', actual);
    }
    case 'GIT_BRANCH_NAME_INVALID':
      return drop(run, snapshot, 'invalid-name');
    case OUTCOME_UNKNOWN_CODE:
      return markUnknown(run, snapshot, record, inFlight, operation.id, code);
    default:
      // A typed refusal or a cancellation: nothing changed, the key is spent.
      return countFailure(run, snapshot, record, code, 'spent');
  }
}

/** Core's `metadata.retryAfterMs` on a busy answer, capped; a default. */
function retryAfterMsOf(error: CoreApiError): number {
  const { metadata } = error;
  const hint =
    typeof metadata === 'object' && metadata !== null
      ? Reflect.get(metadata, 'retryAfterMs')
      : undefined;
  return typeof hint === 'number' && Number.isFinite(hint) && hint >= 0
    ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(hint))
    : DEFAULT_RETRY_AFTER_MS;
}

/**
 * Core answered busy, and the key is spent (R80). A sweep met a turn still
 * running: nothing counts, it waits at least Core's hint. A turn's end waits
 * the hint once, inside its budget, and tries again on a fresh key; a second
 * busy answer counts.
 */
async function busy(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  code: string,
  retryAfterMs: number,
): Promise<StepOutcome> {
  const now = run.deps.now().getTime();
  const fresh = {
    ...record,
    inFlight: null,
    sequence: record.sequence + 1,
    busy: nextBusyCount(record.busy),
    lastCode: code,
  };
  if (!run.ignoreBackoff) {
    // Grows with each consecutive busy answer: a long turn meets a sweep
    // fewer and fewer times, each a fresh key (the busy answer spent one).
    const waitMs = Math.max(retryAfterMs, branchRenameBackoffMs(fresh.busy));
    return write(run, snapshot, {
      record: {
        ...fresh,
        nextAttemptAt: new Date(now + waitMs).toISOString(),
      },
      keepBusy: true,
      outcome: 'waiting',
    });
  }
  const repositoryId = snapshot.repository.id;
  if (
    !run.busyWaited.has(repositoryId) &&
    now + retryAfterMs + MIN_DISPATCH_TIME_MS <= run.deadlineMs
  ) {
    const written = await write(run, snapshot, {
      record: fresh,
      keepBusy: true,
      outcome: 'continue',
    });
    run.busyWaited.add(repositoryId);
    await run.deps.sleep(retryAfterMs);
    return written;
  }
  return countFailure(run, snapshot, record, code, 'spent');
}

export async function applyDispatchError(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  error: unknown,
): Promise<StepOutcome> {
  const code = codeOf(error);
  if (
    !(error instanceof CoreApiError) ||
    code === CORE_CONTRACT_VIOLATION ||
    error.status === 0 ||
    error.status === 408 ||
    error.status === 429 ||
    (error.status >= 500 && code !== NETWORK_GATE_CODE)
  ) {
    // Core may hold it: the same key and body go again next time.
    return countFailure(run, snapshot, record, code, 'kept');
  }
  if (NOT_NOW_CODES.has(code)) {
    // Refused before anything ran (the network gate, a sleeping sandbox).
    return write(run, snapshot, {
      record: {
        ...record,
        inFlight: null,
        sequence: record.sequence + 1,
        lastCode: code,
        nextAttemptAt: new Date(
          run.deps.now().getTime() +
            (code === NETWORK_GATE_CODE ? BRANCH_RENAME_GATE_WAIT_MS : 0),
        ).toISOString(),
      },
      outcome: 'waiting',
    });
  }
  if (BUSY_CODES.has(code)) {
    return busy(run, snapshot, record, code, retryAfterMsOf(error));
  }
  if (code === 'GIT_BRANCH_EXISTS') return collide(run, snapshot, record, code);
  if (error.status === 400) return drop(run, snapshot, `rejected:${code}`);
  // A reused key, a session or repository gone: counted, on a fresh key.
  return countFailure(run, snapshot, record, code, 'spent');
}

/** One retry with a suffix on a fresh key; a second collision drops it. */
async function collide(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  code: string,
): Promise<StepOutcome> {
  if (record.suffix !== null) return drop(run, snapshot, 'name-taken');
  return write(run, snapshot, {
    record: {
      ...record,
      inFlight: null,
      suffix: run.deps.randomSuffix(),
      sequence: record.sequence + 1,
      lastCode: code,
    },
    outcome: 'continue',
  });
}

/**
 * A counted failure. `kept`: the dispatch may have reached Core, so its key
 * and body are sent again; `spent`: a fresh key next time; `unused`: no key
 * was sent. At `BRANCH_RENAME_MAX_ATTEMPTS` the request ends: at once when
 * nothing may have run, otherwise after one final `git/status` read decides
 * what the dispatch did (its outcome is marked unknown; nothing is sent
 * again).
 */
export async function countFailure(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  code: string,
  key: 'kept' | 'spent' | 'unused',
): Promise<StepOutcome> {
  const attempts = record.attempts + 1;
  if (attempts >= BRANCH_RENAME_MAX_ATTEMPTS) {
    if (key === 'kept' && record.inFlight !== null) {
      return write(run, snapshot, {
        record: {
          ...record,
          attempts: BRANCH_RENAME_MAX_ATTEMPTS,
          lastCode: code.slice(0, 64),
          inFlight: { ...record.inFlight, outcomeUnknown: true },
        },
        outcome: 'pending',
      });
    }
    return drop(run, snapshot, `exhausted:${code}`);
  }
  return write(run, snapshot, {
    record: {
      ...record,
      attempts,
      lastCode: code.slice(0, 64),
      nextAttemptAt: new Date(
        run.deps.now().getTime() + branchRenameBackoffMs(attempts),
      ).toISOString(),
      inFlight: key === 'kept' ? record.inFlight : null,
      sequence: key === 'spent' ? record.sequence + 1 : record.sequence,
    },
    outcome: 'pending',
  });
}

/**
 * The key is spent with no proof of what ran: `git/status` decides next,
 * in this attempt when `outcome` is `continue`, else in the next one.
 */
export async function markUnknown(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
  operationId: string,
  code: string,
  outcome: 'pending' | 'continue' = 'pending',
): Promise<StepOutcome> {
  return write(run, snapshot, {
    record: {
      ...record,
      attempts: Math.min(record.attempts + 1, BRANCH_RENAME_MAX_ATTEMPTS),
      lastCode: code,
      inFlight: { ...inFlight, operationId, outcomeUnknown: true },
    },
    outcome,
  });
}

export async function recordRenamed(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  branch: string,
  upstreamUnset: boolean,
): Promise<StepOutcome> {
  if (!isCoreGitBranchName(branch) || branch.length > 255) {
    return drop(run, snapshot, 'unreadable-branch');
  }
  log.info('cloud worktree branch renamed', {
    worktreeId: snapshot.worktreeId,
    repositoryId: snapshot.repository.externalId,
    titleGeneration: record.titleGeneration,
  });
  return write(run, snapshot, {
    record: null,
    repository: {
      branchName: branch,
      ...(upstreamUnset ? { upstreamRef: null } : {}),
    },
    visible: true,
    outcome: 'renamed',
  });
}

/**
 * Locks automatic naming and ends the request. A branch someone made by hand
 * (`observedBranch`, from git/status or Core's `actual_branch`) is recorded
 * with it, so the worktree shows the branch it is on.
 */
export async function lockAndDrop(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  reason: 'pushed' | 'user-renamed',
  observedBranch: string | null = null,
): Promise<StepOutcome> {
  log.info('cloud worktree branch naming locked', {
    worktreeId: snapshot.worktreeId,
    repositoryId: snapshot.repository.externalId,
    titleGeneration: record.titleGeneration,
    reason,
  });
  const recorded =
    observedBranch !== null &&
    observedBranch !== snapshot.repository.branchName &&
    observedBranch.length <= 255 &&
    isCoreGitBranchName(observedBranch);
  return write(run, snapshot, {
    record: null,
    repository: {
      ...(snapshot.repository.branchNameLockedReason === null
        ? { branchNameLockedReason: reason }
        : {}),
      ...(recorded ? { branchName: observedBranch } : {}),
    },
    visible: recorded,
    outcome: 'locked',
  });
}

export async function drop(
  run: RenameRun,
  snapshot: RenameSnapshot,
  reason: string,
): Promise<StepOutcome> {
  log.info('cloud worktree branch rename dropped', {
    worktreeId: snapshot.worktreeId,
    repositoryId: snapshot.repository.externalId,
    reason,
  });
  return write(run, snapshot, { record: null, outcome: 'dropped' });
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

interface RenameWrite {
  /** The next record, or null to clear it. */
  readonly record: CloudWorktreePendingBranchRenameV1 | null;
  readonly repository?: {
    readonly branchName?: string;
    readonly upstreamRef?: null;
    readonly branchNameLockedReason?: string;
  };
  /** A DTO-visible column changed: the worktree's revision moves. */
  readonly visible?: boolean;
  /**
   * A busy answer's own write keeps its `busy` count; every other outcome
   * resets it, so a sweep's wait grows only across consecutive busy answers.
   */
  readonly keepBusy?: boolean;
  readonly outcome: StepOutcome;
}

/**
 * Whether the repository's record under the locks is still the one this
 * attempt read, on a worktree that is not purged.
 */
export async function readRecordLocked(
  tx: Prisma.TransactionClient,
  snapshot: RenameSnapshot,
): Promise<boolean> {
  const worktree = await tx.cloudWorktree.findUnique({
    where: { id: snapshot.worktreeId },
    select: { purgedAt: true },
  });
  const repository = await tx.cloudWorktreeRepository.findUnique({
    where: { id: snapshot.repository.id },
    select: { cloudWorktreeId: true, pendingBranchRename: true },
  });
  return (
    worktree !== null &&
    worktree.purgedAt === null &&
    repository !== null &&
    repository.cloudWorktreeId === snapshot.worktreeId &&
    stableStringify(repository.pendingBranchRename) === snapshot.expected
  );
}

export async function writeRecordLocked(
  tx: Prisma.TransactionClient,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1 | null,
  repository: RenameWrite['repository'] = {},
): Promise<void> {
  const previous = readPendingBranchRename(
    snapshot.repository.pendingBranchRename,
  );
  // Once a cancelled dispatch has been reconciled, keep its terminal marker:
  // a delayed title upgrade must not start automatic naming again.
  const cleared =
    previous !== null && previous !== 'unreadable' && previous.cancelled
      ? branchRenameCancellationJson(
          previous.cancelledAt ?? previous.requestedAt,
        )
      : Prisma.DbNull;
  await tx.cloudWorktreeRepository.updateMany({
    where: { id: snapshot.repository.id, cloudWorktreeId: snapshot.worktreeId },
    data: {
      ...repository,
      pendingBranchRename:
        record === null ? cleared : pendingBranchRenameJson(record),
    },
  });
}

/**
 * Applies one decision under the project and worktree locks, only over the
 * record this attempt read; `continue` (re-read) when it moved meanwhile.
 */
export async function write(
  run: RenameRun,
  snapshot: RenameSnapshot,
  change: RenameWrite,
): Promise<StepOutcome> {
  const applied = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, snapshot.workspaceId);
    await lockCloudWorktree(tx, snapshot.worktreeId, snapshot.workspaceId);
    if (!(await readRecordLocked(tx, snapshot))) return false;
    const record =
      change.record === null || change.keepBusy === true
        ? change.record
        : { ...change.record, busy: 0 };
    await writeRecordLocked(tx, snapshot, record, change.repository);
    if (change.visible === true) {
      await tx.cloudWorktree.updateMany({
        where: { id: snapshot.worktreeId, purgedAt: null },
        data: { revision: { increment: 1 } },
      });
    }
    return true;
  });
  if (!applied) {
    log.info('cloud worktree branch rename record moved; reading again', {
      worktreeId: snapshot.worktreeId,
      at: run.deps.now().toISOString(),
    });
    return 'continue';
  }
  return change.outcome;
}
