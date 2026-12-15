import {
  createRecordedWorkerGitHosts,
  type RecordedWorkerGitHosts,
  type RecordedWorkerGitHostsOptions,
} from './recorded-worker-git-hosts';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from './repository-reads';

// `repositoryKey` reads records and `.git` files only, so the core needs no
// Git read host of its own (the split daemon has none).
const NO_GIT_READS: GitRepositoryReader = {
  read: () => Promise.reject(new GitRepositoryReadError('git_unavailable')),
  selectExecutable: () =>
    Promise.reject(new GitRepositoryReadError('git_unavailable')),
};

/**
 * The repository key resolver of {@link createRecordedWorkerGitHosts}, for a
 * core that serializes Git writes it forwards to a worker (CAN-9221).
 */
export function createRecordedGitRepositoryKeys(
  options: Omit<RecordedWorkerGitHostsOptions, 'git' | 'writes'>,
): RecordedWorkerGitHosts['repositoryKey'] {
  return createRecordedWorkerGitHosts({ ...options, git: NO_GIT_READS })
    .repositoryKey;
}
