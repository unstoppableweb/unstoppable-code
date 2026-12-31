import {
  createRecordedWorkerGitHosts,
  type RecordedWorkerGitHosts,
  type RecordedWorkerGitHostsOptions,
} from './recorded-worker-git-hosts';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from './repository-reads';

const NO_GIT_READS: GitRepositoryReader = {
  read: () => Promise.reject(new GitRepositoryReadError('git_unavailable')),
  selectExecutable: () =>
    Promise.reject(new GitRepositoryReadError('git_unavailable')),
};

export function createRecordedGitRepositoryKeys(
  options: Omit<RecordedWorkerGitHostsOptions, 'git' | 'writes'>,
): RecordedWorkerGitHosts['repositoryKey'] {
  return createRecordedWorkerGitHosts({ ...options, git: NO_GIT_READS })
    .repositoryKey;
}
