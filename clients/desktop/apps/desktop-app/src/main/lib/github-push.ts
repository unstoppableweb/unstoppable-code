import { getPushRemoteUrlStrict, pushBranch } from './git';
import {
  classifyGitHubAuthFailure,
  GitHubAuthFailureError,
} from './github-push-auth-failure';

export function pushBranchWithAuthFailure(repoPath: string): Promise<void> {
  return withGitHubPushAuthFailure(repoPath, () => pushBranch(repoPath));
}

export async function withGitHubPushAuthFailure<T>(
  repoPath: string,
  push: () => Promise<T>,
): Promise<T> {
  let remoteUrl: string | null = null;
  try {
    remoteUrl = await getPushRemoteUrlStrict(repoPath);
  } catch {}
  try {
    return await push();
  } catch (error) {
    if (classifyGitHubAuthFailure(remoteUrl, error))
      throw new GitHubAuthFailureError(error);
    throw error;
  }
}
