// ---------------------------------------------------------------------------
// Repository-backed cloud projects (REG-3021): the typed failure of a project
// whose workspace row already exists. A leaf module (no server imports) so
// routes and their tests can recognize it without loading the orchestration
// service; `cloud-repositories.ts` re-exports it.
// ---------------------------------------------------------------------------

import type { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import type { CloudRepositoryError } from './cloud-repository-errors';

/**
 * A typed failure of a repository project whose workspace row exists. Routes
 * answer `toCloudRepositoryErrorBody(error.error, { workspaceId })` with
 * `error.error.status`, so the client can surface and recover that project.
 */
export class CloudRepositoryWorkspaceError extends Error {
  readonly error: CloudRepositoryError | GitHubCloudConnectionError;
  /** The repository project's public id (the request's external id). */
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
