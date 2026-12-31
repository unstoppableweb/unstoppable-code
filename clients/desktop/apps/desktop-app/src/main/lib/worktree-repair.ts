import type {
  WorktreeDiscovery,
  WorktreeHealthIssue,
} from '@canopy/desktop-shared/types';
import { normalizeGeneratedWorktreeLabel } from '@canopy/protocol/worktree-display-labels';
import { IdentifierValidationError, validateId } from './validation';
import { readWorkspaceWorktrees } from './workspace-persistence';
import { applyWorktreeRowDecision } from './worktree-record-decision-port';
import type {
  WorktreeDiscoveryDecision,
  WorktreeHealthRecordSource,
  WorktreeRecordOutcome,
  WorktreeRecordStatus,
  WorktreeRecoveryDecision,
} from './worktree-record-decisions';

export type {
  WorktreeHealthRecordSource,
  WorktreeRecordOutcome,
  WorktreeRecordStatus,
} from './worktree-record-decisions';

export type WorktreeRecordRefusal = 'invalid-request';

export class WorktreeRecordRefusedError extends Error {
  constructor(
    readonly reason: WorktreeRecordRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeRecordRefusedError';
  }
}

export class WorktreeCheckoutRecordError extends Error {
  readonly reason = 'not-found';

  constructor(message: string) {
    super(message);
    this.name = 'WorktreeCheckoutRecordError';
  }
}

interface WorktreeRowTarget {
  workspaceId: string;
  worktreeId: string;
}

function admitTarget(target: WorktreeRowTarget): void {
  try {
    validateId(target.workspaceId, 'workspaceId');
    validateId(target.worktreeId, 'worktreeId');
  } catch (error) {
    if (error instanceof IdentifierValidationError) {
      throw new WorktreeRecordRefusedError('invalid-request', error.message);
    }
    throw error;
  }
}

export interface WorktreeHealthRecord extends WorktreeRowTarget {
  source: WorktreeHealthRecordSource;
  issue: WorktreeHealthIssue | null;
}

const HEALTH_RECORD_SOURCES: ReadonlySet<string> =
  new Set<WorktreeHealthRecordSource>(['health-check', 'diff-stats']);

export async function recordWorktreeHealth(
  record: WorktreeHealthRecord,
): Promise<WorktreeRecordOutcome> {
  admitTarget(record);
  if (!HEALTH_RECORD_SOURCES.has(record.source)) {
    throw new WorktreeRecordRefusedError(
      'invalid-request',
      'Unknown worktree health record source',
    );
  }
  return applyWorktreeRowDecision(
    { workspaceId: record.workspaceId, worktreeId: record.worktreeId },
    { kind: 'health', source: record.source, issue: record.issue },
  );
}

export type WorktreeDiscoveryRecord = WorktreeRowTarget &
  (
    | { kind: 'environment'; discovery: WorktreeDiscovery }
    | { kind: 'branch-prompt'; sent: boolean }
  );

export async function recordWorktreeDiscovery(
  record: WorktreeDiscoveryRecord,
): Promise<WorktreeRecordOutcome> {
  admitTarget(record);
  return applyWorktreeRowDecision(
    { workspaceId: record.workspaceId, worktreeId: record.worktreeId },
    discoveryDecision(record),
  );
}

function discoveryDecision(
  record: WorktreeDiscoveryRecord,
): WorktreeDiscoveryDecision {
  if (record.kind === 'environment') {
    return { kind: 'discovery.environment', discovery: record.discovery };
  }
  if (record.kind === 'branch-prompt' && typeof record.sent === 'boolean') {
    return { kind: 'discovery.branch-prompt', sent: record.sent };
  }
  throw new WorktreeRecordRefusedError(
    'invalid-request',
    'Unknown worktree discovery record',
  );
}

export interface WorktreeGeneratedLabelRecord extends WorktreeRowTarget {
  label: string;
  provisional: boolean;
}

export async function recordGeneratedWorktreeLabel(
  record: WorktreeGeneratedLabelRecord,
): Promise<WorktreeRecordOutcome> {
  admitTarget(record);
  const label = normalizeGeneratedWorktreeLabel(record.label);
  if (label === null || label !== record.label) {
    throw new WorktreeRecordRefusedError(
      'invalid-request',
      'Generated worktree labels must be normalized',
    );
  }
  return applyWorktreeRowDecision(
    { workspaceId: record.workspaceId, worktreeId: record.worktreeId },
    { kind: 'label.generated', label, provisional: record.provisional },
  );
}

export type WorktreeRecoveryReconcile = WorktreeRowTarget & {
  createdAt: string;
} & (
    | { kind: 'promote-pending'; branchName: string }
    | { kind: 'complete-source-root-repair'; operationId: string }
    | {
        kind: 'expose-create-reservation';
        operationId: string;
        worktreePath: string;
      }
    | { kind: 'expose-split-reservation'; worktreePath: string }
  );

export async function reconcileWorktreeRecovery(
  command: WorktreeRecoveryReconcile,
): Promise<WorktreeRecordOutcome> {
  admitTarget(command);
  if (typeof command.createdAt !== 'string' || !command.createdAt) {
    throw new WorktreeRecordRefusedError(
      'invalid-request',
      'A recovery reconcile needs the observed createdAt',
    );
  }
  return applyWorktreeRowDecision(
    { workspaceId: command.workspaceId, worktreeId: command.worktreeId },
    reconcileDecision(command),
  );
}

export async function recordCheckoutRepository(
  command: WorktreeRowTarget & {
    checkoutPath: string;
    repositoryPath: string;
    createdAt?: string;
  },
): Promise<WorktreeRecordStatus> {
  admitTarget(command);
  const target = {
    workspaceId: command.workspaceId,
    worktreeId: command.worktreeId,
  };
  const createdAt =
    command.createdAt ??
    (
      await readWorkspaceWorktrees(command.workspaceId, {
        persistRemovalCleanup: false,
      })
    ).find((row) => row.uuid === command.worktreeId)?.createdAt;
  if (createdAt === undefined) return 'unchanged';
  const { status } = await applyWorktreeRowDecision(target, {
    kind: 'recovery.record-checkout-repository',
    createdAt,
    checkoutPath: command.checkoutPath,
    repositoryPath: command.repositoryPath,
  });
  if (status === 'not-found')
    throw new WorktreeCheckoutRecordError(
      'The worktree changed while its checkout repository was being recorded.',
    );
  return status;
}

function reconcileDecision(
  command: WorktreeRecoveryReconcile,
): WorktreeRecoveryDecision {
  const { createdAt } = command;
  switch (command.kind) {
    case 'complete-source-root-repair':
      return {
        kind: 'recovery.complete-source-root-repair',
        createdAt,
        operationId: command.operationId,
      };
    case 'expose-create-reservation':
      return {
        kind: 'recovery.expose-create-reservation',
        createdAt,
        operationId: command.operationId,
        worktreePath: command.worktreePath,
      };
    case 'promote-pending': {
      const { branchName } = command;
      if (typeof branchName !== 'string' || !branchName.trim()) {
        throw new WorktreeRecordRefusedError(
          'invalid-request',
          'A promoted worktree needs a branch name',
        );
      }
      return { kind: 'recovery.promote-pending', createdAt, branchName };
    }
    case 'expose-split-reservation':
      return {
        kind: 'recovery.expose-split-reservation',
        createdAt,
        worktreePath: command.worktreePath,
      };
    default:
      throw new WorktreeRecordRefusedError(
        'invalid-request',
        'Unknown worktree recovery reconcile',
      );
  }
}
