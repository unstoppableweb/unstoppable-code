import { join } from 'node:path';
import { APP_SCOPE_PROJECT_IDS } from '@canopy/protocol/chat-targets';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { normalizeCoreWorkspaceActivitySectionOrder } from '../workspace/core-workspace-projection';
import {
  pullRequestRepositoryUnavailable,
  type CorePullRequestHost,
} from './core-pull-request';
import { isGitHubRepositoryRef } from './pull-request-ids';
import type {
  GitHubRepositoryRef,
  GitHubRequestHandle,
} from './request-handle';

const GITHUB_REMOTE =
  /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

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

export function recordedWorkspaceType(
  document: Record<string, unknown>,
): 'single-repo' | 'multi-repo' | 'cowork' {
  const { type } = document;
  if (type === 'single-repo' || type === 'multi-repo' || type === 'cowork')
    return type;
  return typeof document.repoPath === 'string' ? 'single-repo' : 'multi-repo';
}

function recordedLocation(
  document: Record<string, unknown>,
  repoId: string | undefined,
): string | null {
  const type = recordedWorkspaceType(document);
  const own = repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID;
  if (own)
    return type === 'single-repo'
      ? text(document.repoPath)
      : type === 'multi-repo'
        ? text(document.sourceRepoPath)
        : null;
  if (type !== 'multi-repo' || !Array.isArray(document.repos)) return null;
  const repos: unknown[] = document.repos;
  const member = repos.find(
    (candidate) => isRecord(candidate) && candidate.id === repoId,
  );
  return isRecord(member) ? text(member.repoPath) : null;
}

export interface DaemonPullRequestHostOptions {
  readonly github: GitHubRequestHandle;
  readonly dataRoot: string;
  readonly readOriginUrl: (repoPath: string) => Promise<string>;
  readonly searchTitles: (
    repository: GitHubRepositoryRef,
    query: string,
  ) => Promise<readonly { readonly number: number }[]>;
}

export function createDaemonPullRequestHost(
  options: DaemonPullRequestHostOptions,
): CorePullRequestHost {
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const host: CorePullRequestHost = {
    github: options.github,
    async searchPullRequests(repository, query, limit, signal) {
      const github = await host.resolveRepository(repository, 'read');
      if (github === null) throw pullRequestRepositoryUnavailable();
      const found = await options.searchTitles(github, query);
      const records = await Promise.all(
        found
          .slice(0, limit)
          .map(({ number }) =>
            options.github.getPullRequest(
              { ...github, number },
              { refresh: false, signal },
            ),
          ),
      );
      return { github, records };
    },
    async resolveRepository({ workspaceId, repoId }, access) {
      if (
        access === 'write' &&
        workspaceId === APP_SCOPE_PROJECT_IDS.sharedContainerViewer
      )
        return null;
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
  return host;
}

function recordedLocations(document: Record<string, unknown>): string[] {
  const own = recordedLocation(document, undefined);
  const members: unknown[] =
    recordedWorkspaceType(document) === 'multi-repo' &&
    Array.isArray(document.repos)
      ? document.repos
      : [];
  return [
    ...(own === null ? [] : [own]),
    ...members.flatMap((member) => {
      const location = isRecord(member) ? text(member.repoPath) : null;
      return location === null ? [] : [location];
    }),
  ];
}

const repositoryKey = ({ owner, repo }: GitHubRepositoryRef): string =>
  `${owner}/${repo.replace(/\.git$/i, '')}`.toLowerCase();

export function createRecordedGitHubRepositories(options: {
  readonly dataRoot: string;
  readonly readOriginUrl: (repoPath: string) => Promise<string>;
}): (ref: GitHubRepositoryRef) => Promise<boolean> {
  const readers = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const index = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifests = readers.manifest();
  return async (ref) => {
    const wanted = repositoryKey(ref);
    let workspaceIds: string[];
    try {
      workspaceIds = (await index.readStored()).entries.map(({ id }) => id);
    } catch {
      return false;
    }
    for (const workspaceId of workspaceIds) {
      const manifest = await manifests.read(workspaceId).catch(() => null);
      if (manifest?.authority !== 'ok') continue;
      for (const location of recordedLocations(manifest.document)) {
        const origin = await options
          .readOriginUrl(location)
          .then(githubRepositoryOfRemote, () => null);
        if (origin !== null && repositoryKey(origin) === wanted) return true;
      }
    }
    return false;
  };
}
