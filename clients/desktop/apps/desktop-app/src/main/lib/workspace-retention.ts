import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { acquireWorkspaceArchiveRetentionLease } from '../services/split-lock-service';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { validateId } from './validation';
import type { W5BoundaryOptions } from './w5-boundary-operation';

/*
 * `core.workspace.retention.update` is decided only by the daemon's hosted
 * settings module (CAN-4414, `daemon-worktree-settings-route.ts`); main keeps
 * the request's types, its patch validation and the hold it sends under.
 */

/** The caller of a retention change. */
export type WorkspaceRetentionSource =
  /** `workspace:set-archive-retention`. */
  'workspace_settings';

/**
 * The typed fields of `core.workspace.retention.update` (CAN-3799). The
 * archive retention is always set; an absent Auto Delete field is unchanged.
 */
export interface WorkspaceRetentionPatch {
  /** Days archives are kept; `null` keeps them until deleted. */
  archiveRetentionDays: number | null;
  /** Days of inactivity before Auto Delete; `null` turns it off. */
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
}

/** `expectedRevision` is the workspace revision (`workspace:{id}`). */
export interface WorkspaceRetentionUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  patch: WorkspaceRetentionPatch;
  source: WorkspaceRetentionSource;
}

export interface WorkspaceRetentionUpdateOutcome {
  workspaceId: string;
  /**
   * Whether this change turned Auto Delete on, so every worktree's activity
   * was stamped first and none is deleted for inactivity before it.
   */
  activityBaselineRecorded: boolean;
}

export type WorkspaceRetentionRefusal =
  | 'invalid-patch'
  | 'not-found'
  | 'unsupported-for-cowork'
  | 'retention-busy'
  | 'configuration-unavailable';

/** The retention change was refused before anything was written. */
export class WorkspaceRetentionRefusedError extends Error {
  constructor(
    readonly reason: WorkspaceRetentionRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceRetentionRefusedError';
  }
}

function isDayCount(value: unknown, minimum: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= MAX_ARCHIVE_RETENTION_DAYS
  );
}

/**
 * Validates a caller-supplied patch (IPC payloads are untyped at runtime)
 * with the messages the desktop has always shown, before it is sent.
 */
export function validateWorkspaceRetentionPatch(
  patch: WorkspaceRetentionPatch,
): void {
  const { archiveRetentionDays, autoArchiveDays } = patch;
  if (archiveRetentionDays !== null && !isDayCount(archiveRetentionDays, 0)) {
    throw new WorkspaceRetentionRefusedError(
      'invalid-patch',
      `Archive retention must be null or an integer from 0 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  }
  if (
    autoArchiveDays !== undefined &&
    autoArchiveDays !== null &&
    !isDayCount(autoArchiveDays, 1)
  ) {
    throw new WorkspaceRetentionRefusedError(
      'invalid-patch',
      `Auto Delete inactivity must be null or an integer from 1 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  }
  const deleteBranch: unknown = patch.autoArchiveDeleteBranch;
  if (deleteBranch !== undefined && typeof deleteBranch !== 'boolean') {
    throw new WorkspaceRetentionRefusedError(
      'invalid-patch',
      'Auto Delete branch deletion must be a boolean',
    );
  }
}

/**
 * Runs `work` holding the retention lease, which a split or deletion of this
 * workspace refuses (and is refused by), then the archived-workspace
 * operation lock. Every retention save the daemon decides (CAN-4414) is sent
 * under it, since splits, deletions and archive operations still run in this
 * process. A busy lease is refused as `retention-busy`, with nothing sent.
 */
export async function withWorkspaceRetentionHold<T>(
  workspaceId: string,
  work: () => Promise<T>,
): Promise<T> {
  validateId(workspaceId, 'workspaceId');
  let releaseRetentionLease: () => void;
  try {
    releaseRetentionLease = acquireWorkspaceArchiveRetentionLease(workspaceId);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new WorkspaceRetentionRefusedError('retention-busy', error.message);
  }
  try {
    return await withArchivedWorkspaceOperationLock(workspaceId, work);
  } finally {
    releaseRetentionLease();
  }
}
