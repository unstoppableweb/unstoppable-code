import {
  readCloudWorkspaceExecution,
  type CloudWorkspaceExecutionSummary,
} from '@/lib/cloud/cloud-repository-contracts';
import { CLOUD_WORKTREE_ERROR_COPY } from '@/lib/cloud/cloud-worktree-errors';

export const CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE =
  "Couldn't read this project's details. Reload the page and try again.";

export const CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE =
  CLOUD_WORKTREE_ERROR_COPY['cloud-worktree-template-not-ready'];

export const CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE =
  "New worktrees aren't available yet.";

export interface CloudWorktreeCreationGates {
  readonly cloudGitEnabled: boolean;
  readonly worktreeCreationAvailable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readCloudWorkspaceRowExecution(
  value: unknown,
): CloudWorkspaceExecutionSummary | null {
  const execution = readCloudWorkspaceExecution(value);
  if (execution !== null) return execution;
  if (isRecord(value) && value.executionKind === 'REPOSITORY') {
    return { executionKind: 'REPOSITORY', repository: null };
  }
  return null;
}

export function isCloudWorkspaceExecutionAvailable(
  execution: CloudWorkspaceExecutionSummary | null,
): boolean {
  return execution !== null;
}

export function cloudWorktreeCreationRefusal(
  execution: CloudWorkspaceExecutionSummary | null,
  gates: CloudWorktreeCreationGates,
): string | null {
  if (execution === null || execution.executionKind !== 'REPOSITORY') {
    return null;
  }
  if (!gates.cloudGitEnabled || !gates.worktreeCreationAvailable) {
    return CLOUD_WORKTREE_CREATION_UNAVAILABLE_MESSAGE;
  }
  return execution.repository?.provisioningState === 'READY'
    ? null
    : CLOUD_WORKTREE_SETUP_NOT_READY_MESSAGE;
}
