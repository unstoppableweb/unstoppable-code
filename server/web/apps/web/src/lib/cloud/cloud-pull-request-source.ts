import {
  fetchPullRequestSource,
  isGitHubApiError,
  isGitHubInstallationTokenError,
  type GitHubPullRequestSource,
} from '@/lib/github/app-client';
import { resolveCloudProjectRepository } from './cloud-project-repository';

export type CloudPullRequestSourceErrorCode =
  | 'pr_not_found'
  | 'pr_not_in_repository';

export class CloudPullRequestSourceError extends Error {
  constructor(readonly code: CloudPullRequestSourceErrorCode) {
    super(
      code === 'pr_not_found'
        ? 'Pull request not found.'
        : 'The pull request must come from this project’s repository.',
    );
    this.name = 'CloudPullRequestSourceError';
  }
}

export interface CloudPullRequestSourceInput {
  readonly userId: number;
  readonly workspaceExternalId: string;
  readonly number: number;
}

export interface CloudPullRequestSource {
  readonly number: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly title: string;
}

/**
 * Resolve a project's PR without a chat, session, or checkout. Like desktop's
 * worktree-create resolver, closed and merged PRs remain usable; only a
 * missing PR or a head outside the project's root repository is refused.
 */
export async function resolveCloudPullRequestSource(
  input: CloudPullRequestSourceInput,
): Promise<CloudPullRequestSource> {
  if (!Number.isSafeInteger(input.number) || input.number <= 0) {
    throw new CloudPullRequestSourceError('pr_not_found');
  }
  const repository = await resolveCloudProjectRepository({
    userId: input.userId,
    workspaceExternalId: input.workspaceExternalId,
  });
  let source: GitHubPullRequestSource;
  try {
    source = await fetchPullRequestSource(
      repository.installationId,
      repository.ownerLogin,
      repository.repoName,
      input.number,
    );
  } catch (error) {
    // A missing installation is not a missing PR. Preserve its typed failure
    // for the caller rather than reporting a misleading resource refusal.
    if (
      isGitHubApiError(error) &&
      error.status === 404 &&
      !isGitHubInstallationTokenError(error)
    ) {
      throw new CloudPullRequestSourceError('pr_not_found');
    }
    throw error;
  }
  if (
    source.headRepoId === null ||
    source.headRepoId !== repository.providerRepoId
  ) {
    throw new CloudPullRequestSourceError('pr_not_in_repository');
  }
  return {
    number: source.number,
    headBranch: source.headRef,
    headSha: source.headSha,
    baseBranch: source.baseRef,
    title: source.title,
  };
}
