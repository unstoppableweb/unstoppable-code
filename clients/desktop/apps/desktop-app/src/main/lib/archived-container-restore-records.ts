import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import {
  applyArchiveRestoreRecordDecision,
  applyArchiveRestoreRemovalDecision,
} from './archived-container-restore-decision-port';
import { IdentifierValidationError, validateId } from './validation';
import { w5NamedUnreadable } from './w5-file-store';
import { WorktreeRegistryUnreadableError } from './worktree-list-repository';
import type {
  ArchiveRestoreRecordDecision,
  ArchiveRestoreRecordOutcome,
} from './worktree-record-decisions';
import type { W5CommitOptions } from './w5-commit-scope';
import {
  commitW5BoundaryStep,
  w5CompositionLocks,
} from './w5-composition-operation';

export type ArchiveRestoreRecordSource = 'archived_container_restore';

const SOURCES: ReadonlySet<string> = new Set<ArchiveRestoreRecordSource>([
  'archived_container_restore',
]);

export interface RestoredWorktreeRow {
  stagingId: string;
  uuid: string;
  displayName: string;
  createdAt: string;
  branchName: string;
  label: string;
  includedRepoIds?: readonly string[];
}

export interface RestoredWorktreeRecord {
  source: ArchiveRestoreRecordSource;
  workspaceId: string;
  archiveId: string;
  worktree: RestoredWorktreeRow;
}

export type RestoredWorktreeRecordStatus = 'recorded' | 'already-recorded';

export interface RestoredWorktreeRecordOutcome {
  status: RestoredWorktreeRecordStatus;
  worktree: WorktreeData;
}

export type RestoredWorktreeRecordRefusal =
  | 'invalid-request'
  | 'identity-changed'
  | 'destination-removed'
  | 'worktrees-unavailable';

export class RestoredWorktreeRecordRefusedError extends Error {
  constructor(
    readonly reason: RestoredWorktreeRecordRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'RestoredWorktreeRecordRefusedError';
  }
}

function refuse(
  reason: RestoredWorktreeRecordRefusal,
  message: string,
): RestoredWorktreeRecordRefusedError {
  return new RestoredWorktreeRecordRefusedError(reason, message);
}

function admitIds(ids: Array<[string, string]>): void {
  try {
    for (const [value, label] of ids) validateId(value, label);
  } catch (error) {
    if (error instanceof IdentifierValidationError) {
      throw refuse('invalid-request', error.message);
    }
    throw error;
  }
}

function admitSource(source: string): void {
  if (!SOURCES.has(source)) {
    throw refuse('invalid-request', 'Unknown archive restore record source');
  }
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function admitRecord(record: RestoredWorktreeRecord): void {
  admitSource(record.source);
  admitIds([
    [record.workspaceId, 'workspaceId'],
    [record.worktree.stagingId, 'restoreStaging.id'],
    [record.worktree.uuid, 'worktreeId'],
  ]);
  const { createdAt, branchName, label, displayName, includedRepoIds, uuid } =
    record.worktree;
  if (
    !isWorktreeUuid(uuid) ||
    !isNonBlank(displayName) ||
    !isNonBlank(record.archiveId) ||
    !isNonBlank(createdAt) ||
    !isNonBlank(branchName) ||
    typeof label !== 'string' ||
    (includedRepoIds !== undefined &&
      (!Array.isArray(includedRepoIds) ||
        !includedRepoIds.every((repoId) => typeof repoId === 'string')))
  ) {
    throw refuse('invalid-request', 'Invalid restored worktree record');
  }
}

function toRow(record: RestoredWorktreeRecord): WorktreeData {
  const { uuid, displayName, branchName, createdAt, label, includedRepoIds } =
    record.worktree;
  return {
    uuid,
    displayName,
    branchName,
    createdAt,
    label,
    restoredFromFilesOnlyArchiveId: record.archiveId,
    ...(includedRepoIds === undefined
      ? {}
      : { includedRepoIds: [...includedRepoIds] }),
  };
}

async function stageRestoredWorktree(
  record: RestoredWorktreeRecord,
): Promise<RestoredWorktreeRecordOutcome> {
  admitRecord(record);
  const decision: ArchiveRestoreRecordDecision = {
    kind: 'archive.container.restore.record',
    worktree: toRow(record),
  };
  const { uuid, createdAt } = decision.worktree;
  const worktreeName = worktreeNameOf(decision.worktree);
  let applied: ArchiveRestoreRecordOutcome;
  try {
    applied = await applyArchiveRestoreRecordDecision(
      record.workspaceId,
      decision,
    );
  } catch (error) {
    if (error instanceof WorktreeRegistryUnreadableError) {
      const named = w5NamedUnreadable(error.cause);
      throw refuse(
        'worktrees-unavailable',
        named
          ? `${named.message} Staged recovery worktree ${worktreeName} was not recorded; the archived container was preserved.`
          : `The worktree list could not be fully read, so staged recovery worktree ${worktreeName} was not recorded; the archived container was preserved.`,
      );
    }
    throw error;
  }
  const { decided } = applied;
  if (decided?.status === 'identity-changed') {
    throw refuse(
      'identity-changed',
      `Staged recovery worktree ${worktreeName} no longer matches its destination identity; the archived container was preserved.`,
    );
  }
  const committed = applied.worktrees.find(
    (worktree) => worktree.uuid === uuid && worktree.createdAt === createdAt,
  );
  if (!decided || !committed) {
    throw refuse(
      'destination-removed',
      `Staged recovery worktree ${worktreeName} was removed before it could be recorded; the archived container was preserved.`,
    );
  }
  return { status: decided.status, worktree: decided.worktree };
}

export function recordRestoredWorktree(
  record: RestoredWorktreeRecord,
  commit?: W5CommitOptions,
): Promise<RestoredWorktreeRecordOutcome> {
  return commitW5BoundaryStep(
    commit,
    commit ? w5CompositionLocks({ lists: [record.workspaceId] }) : [],
    () => stageRestoredWorktree(record),
  );
}

export interface RestoredWorktreeRemoval {
  source: ArchiveRestoreRecordSource;
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
}

export type RestoredWorktreeRemovalStatus = 'removed' | 'not-found';

export async function removeRestoredWorktreeRecord(
  removal: RestoredWorktreeRemoval,
): Promise<{ status: RestoredWorktreeRemovalStatus }> {
  admitSource(removal.source);
  admitIds([
    [removal.workspaceId, 'workspaceId'],
    [removal.worktreeId, 'worktreeId'],
  ]);
  if (!isNonBlank(removal.createdAt)) {
    throw refuse(
      'invalid-request',
      'A restored worktree removal needs the recorded createdAt',
    );
  }
  return applyArchiveRestoreRemovalDecision(removal.workspaceId, {
    kind: 'archive.container.restore.remove',
    worktree: { uuid: removal.worktreeId, createdAt: removal.createdAt },
  });
}
