import { join } from 'node:path';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { CorePullRequestHost } from './core-pull-request';
import { isGitHubRepositoryRef } from './pull-request-ids';
import type {
  GitHubRepositoryRef,
  GitHubRequestHandle,
} from './request-handle';

const GITHUB_REMOTE =
  /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

/** The GitHub repository an `origin` URL names, or `null` for any other remote. */
export function githubRepositoryOfRemote(
  url: string,
): GitHubRepositoryRef | null {
  const match = GITHUB_REMOTE.exec(url.trim());
  if (!match) return null;
  const [, owner, repo] = match;
  return isGitHubRepositoryRef(owner, repo)
    ? { owner, repo: repo ?? '' }
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The repository location a workspace manifest records for `repoId`. */
function recordedLocation(
  document: Record<string, unknown>,
  repoId: string | undefined,
): string | null {
  const own = repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID;
  if (own)
    return document.type === 'single-repo'
      ? text(document.repoPath)
      : document.type === 'multi-repo'
        ? text(document.sourceRepoPath)
        : null;
  if (document.type !== 'multi-repo' || !Array.isArray(document.repos))
    return null;
  const repos: unknown[] = document.repos;
  const member = repos.find(
    (candidate) => isRecord(candidate) && candidate.id === repoId,
  );
  return isRecord(member) ? text(member.repoPath) : null;
}

export interface DaemonPullRequestHostOptions {
  readonly github: GitHubRequestHandle;
  /** The canonical data root; workspace manifests live under `workspaces/`. */
  readonly dataRoot: string;
  /** `git remote get-url origin` in the repository, through the daemon's Git reader. */
  readonly readOriginUrl: (repoPath: string) => Promise<string>;
}

/**
 * The daemon's `core.pullRequest` read host (CAN-4109): a recorded
 * repository's workspace manifest names its checkout, and that checkout's
 * `origin` names the GitHub repository at call time. Writes stay with the
 * desktop, so write access resolves nothing here.
 */
export function createDaemonPullRequestHost(
  options: DaemonPullRequestHostOptions,
): CorePullRequestHost {
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  return {
    github: options.github,
    async resolveRepository({ workspaceId, repoId }, access) {
      if (access === 'write') return null;
      const manifest = await manifests.read(workspaceId);
      if (manifest.authority !== 'ok') return null;
      const location = recordedLocation(manifest.document, repoId);
      if (location === null) return null;
      try {
        return githubRepositoryOfRemote(await options.readOriginUrl(location));
      } catch {
        return null;
      }
    },
  };
}
