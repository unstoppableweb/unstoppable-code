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
export const ASLEEP_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
]);
export const BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
]);
const MAX_RETRY_AFTER_MS = 5_000;
const DEFAULT_RETRY_AFTER_MS = 2_000;
const MIN_DISPATCH_TIME_MS = 3_000;
export const NOT_NOW_CODES: ReadonlySet<string> = new Set([
  ...ASLEEP_CODES,
  NETWORK_GATE_CODE,
  'SANDBOX_NOT_READY_FOR_GIT_OPERATION',
  'SANDBOX_RECOVERY_NEEDED',
  'SANDBOX_PROVIDER_GENERATION_MISMATCH',
  'GIT_REPOSITORY_NOT_READY',
]);

export type CloudWorktreeBranchRenameCore = Pick<
  CoreFacade,
  | 'getSessionGitStatus'
  | 'postSessionGitBranchRename'
  | 'getSessionGitOperation'
>;

export interface CloudWorktreeBranchRenameDependencies {
  readonly core: CloudWorktreeBranchRenameCore;
  readonly suggestBranchName: (prompt: string) => Promise<string>;
  readonly now: () => Date;
  readonly randomSuffix: () => string;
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

export interface RenameSnapshot {
  readonly worktreeId: number;
  readonly workspaceId: number;
  readonly userId: number;
  readonly coreAccountId: string;
  readonly row: RenameWorktreeRow;
  readonly repository: RenameRepositoryRow;
  readonly record: CloudWorktreePendingBranchRenameV1 | 'unreadable' | null;
  readonly expected: string;
}

export interface RenameRun {
  readonly deps: CloudWorktreeBranchRenameDependencies;
  readonly deadlineMs: number;
  readonly ignoreBackoff: boolean;
  readonly busyWaited: Set<number>;
}

export type StepOutcome =
  | 'continue'
  | 'idle'
  | 'renamed'
  | 'locked'
  | 'dropped'
  | 'pending'
  | 'waiting'
  | 'not-due';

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
    return busy(run, snapshot, record, code, DEFAULT_RETRY_AFTER_MS);
  }
  switch (code) {
    case 'GIT_BRANCH_EXISTS':
      return collide(run, snapshot, record, code);
    case 'GIT_BRANCH_MISMATCH': {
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
      return countFailure(run, snapshot, record, code, 'spent');
  }
}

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
    return countFailure(run, snapshot, record, code, 'kept');
  }
  if (NOT_NOW_CODES.has(code)) {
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
  return countFailure(run, snapshot, record, code, 'spent');
}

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

interface RenameWrite {
  readonly record: CloudWorktreePendingBranchRenameV1 | null;
  readonly repository?: {
    readonly branchName?: string;
    readonly upstreamRef?: null;
    readonly branchNameLockedReason?: string;
  };
  readonly visible?: boolean;
  readonly keepBusy?: boolean;
  readonly outcome: StepOutcome;
}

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
