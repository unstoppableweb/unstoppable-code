import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { acquireWorkspaceArchiveRetentionLease } from '../services/split-lock-service';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { validateId } from './validation';
import type { W5BoundaryOptions } from './w5-boundary-operation';

export type WorkspaceRetentionSource = 'workspace_settings';

export interface WorkspaceRetentionPatch {
  archiveRetentionDays: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
}

export interface WorkspaceRetentionUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  patch: WorkspaceRetentionPatch;
  source: WorkspaceRetentionSource;
}

export interface WorkspaceRetentionUpdateOutcome {
  workspaceId: string;
  activityBaselineRecorded: boolean;
}

export type WorkspaceRetentionRefusal =
  | 'invalid-patch'
  | 'not-found'
  | 'unsupported-for-cowork'
  | 'retention-busy'
  | 'configuration-unavailable';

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
