import type { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import type { CloudRepositoryError } from './cloud-repository-errors';

export class CloudRepositoryWorkspaceError extends Error {
  readonly error: CloudRepositoryError | GitHubCloudConnectionError;
  readonly workspaceId: string;

  constructor(
    error: CloudRepositoryError | GitHubCloudConnectionError,
    workspaceId: string,
  ) {
    super(error.message);
    this.name = 'CloudRepositoryWorkspaceError';
    this.error = error;
    this.workspaceId = workspaceId;
  }
}

export function isCloudRepositoryWorkspaceError(
  error: unknown,
): error is CloudRepositoryWorkspaceError {
  return error instanceof CloudRepositoryWorkspaceError;
}
