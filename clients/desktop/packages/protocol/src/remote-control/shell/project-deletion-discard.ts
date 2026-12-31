import type { WorktreeDiscardDescription } from './worktree-discard';

export interface ProjectDeletionDiscardItem {
  worktreeName?: string;
  description: WorktreeDiscardDescription;
}

export interface ProjectDeletionInterruptedDeletion {
  operationId: string;
}

export interface ProjectDeletionPendingRecovery {
  operationId: string;
  confirmation: string;
}

export const MANAGED_FOLDER_REPOSITORIES_MAX = 500;
export const MANAGED_FOLDER_PATH_MAX_LENGTH = 4096;

export interface ManagedFolderReview {
  repositories: { path: string }[];
  search: 'complete' | 'unreadable' | 'limit';
}

export interface ConfirmedRepositories {
  paths: string[];
  searchIncomplete?: true;
}

export function managedFolderNeedsConfirmation(
  review: ManagedFolderReview,
): boolean {
  return review.repositories.length > 0 || review.search !== 'complete';
}

export function confirmsManagedFolder(
  review: ManagedFolderReview,
  confirmed: ConfirmedRepositories | undefined,
): boolean {
  if (!managedFolderNeedsConfirmation(review)) return true;
  if (!confirmed) return false;
  if (confirmed.searchIncomplete === true) return true;
  if (review.search !== 'complete') return false;
  const paths = new Set(confirmed.paths);
  return review.repositories.every(({ path }) => paths.has(path));
}

export interface ProjectDeletionDiscardDescription {
  managedFolder?: ManagedFolderReview;
  pendingRecovery?: ProjectDeletionPendingRecovery[];
  version: 1;
  workspaceId: string;
  status: 'discardable' | 'refused';
  items: ProjectDeletionDiscardItem[];
  interruptedDeletion?: ProjectDeletionInterruptedDeletion;
}

export interface RemoteControlProjectDeletionDiscardDescribePayload {
  workspaceId: string;
  retainedArchives?: boolean;
}
