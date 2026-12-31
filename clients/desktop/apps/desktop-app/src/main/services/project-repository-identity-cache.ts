import {
  parseRemoteControlRepositoryIdentity,
  type RemoteControlRepositoryIdentity,
} from '@canopy/protocol/remote-control/shell';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { parseGitHubRemote } from '../lib/github-pr';
import { recordedRepositoryPath } from '../lib/workspace-recorded-repo';
import { readWorkspaceConfigDetailed } from '../lib/workspace-persistence';
import { peekDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { readRepositoryRemoteUrl } from '../canopy-runtime/worker-git-dispatch';
import { scheduleDesktopStructureChanged } from './desktop-structure-signal';

export const PROJECT_REPOSITORY_IDENTITY_REFRESH_MS = 10 * 60_000;
export const PROJECT_REPOSITORY_IDENTITY_RETRY_MS = 30_000;

interface ProjectRepositoryIdentityEntry {
  readonly repositoryIdentity: RemoteControlRepositoryIdentity | null;
  readonly refreshAt: number;
}

type ProjectRepositoryIdentityLookup =
  | {
      readonly status: 'resolved';
      readonly repositoryIdentity: RemoteControlRepositoryIdentity | null;
    }
  | { readonly status: 'failed' };

const PROJECT_REPOSITORY_IDENTITY_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-project-repository-identity-cache',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};

const entries = new Map<string, ProjectRepositoryIdentityEntry>();
const pendingRepoPaths = new Set<string>();
const discardedRepoPaths = new Set<string>();
let lookupQueue: Promise<void> = Promise.resolve();

function sameRepositoryIdentity(
  left: RemoteControlRepositoryIdentity | null,
  right: RemoteControlRepositoryIdentity | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.owner === right.owner &&
      left.repo === right.repo)
  );
}

async function lookUpRepositoryIdentity(
  workspaceId: string,
  repoPath: string,
): Promise<ProjectRepositoryIdentityLookup> {
  try {
    const detail = await readWorkspaceConfigDetailed(workspaceId);
    if (detail.authority !== 'ok') return { status: 'failed' };

    const rootRepoPath = recordedRepositoryPath(detail.config);
    if (!rootRepoPath) return { status: 'resolved', repositoryIdentity: null };
    if (rootRepoPath !== repoPath) return { status: 'failed' };

    const runtime = peekDesktopCanopyRuntime();
    if (!runtime) return { status: 'failed' };
    const { remoteUrl } = await readRepositoryRemoteUrl(
      runtime,
      PROJECT_REPOSITORY_IDENTITY_CALLER,
      rootRepoPath,
    );
    if (remoteUrl === null) return { status: 'failed' };

    const githubRemote = parseGitHubRemote(remoteUrl);
    return {
      status: 'resolved',
      repositoryIdentity:
        githubRemote === null
          ? null
          : (parseRemoteControlRepositoryIdentity(githubRemote) ?? null),
    };
  } catch {
    return { status: 'failed' };
  }
}

function recordLookup(
  repoPath: string,
  lookup: ProjectRepositoryIdentityLookup,
): void {
  if (discardedRepoPaths.delete(repoPath)) return;
  const previousIdentity = entries.get(repoPath)?.repositoryIdentity ?? null;
  if (lookup.status === 'failed') {
    entries.set(repoPath, {
      repositoryIdentity: previousIdentity,
      refreshAt: Date.now() + PROJECT_REPOSITORY_IDENTITY_RETRY_MS,
    });
    return;
  }
  entries.set(repoPath, {
    repositoryIdentity: lookup.repositoryIdentity,
    refreshAt: Date.now() + PROJECT_REPOSITORY_IDENTITY_REFRESH_MS,
  });
  if (!sameRepositoryIdentity(previousIdentity, lookup.repositoryIdentity)) {
    scheduleDesktopStructureChanged('structural.project-repository-identity');
  }
}

function scheduleLookup(workspaceId: string, repoPath: string): void {
  if (pendingRepoPaths.has(repoPath)) return;
  pendingRepoPaths.add(repoPath);
  discardedRepoPaths.delete(repoPath);
  lookupQueue = lookupQueue
    .then(async (): Promise<void> => {
      recordLookup(
        repoPath,
        await lookUpRepositoryIdentity(workspaceId, repoPath),
      );
    })
    .catch(() => undefined)
    .finally(() => {
      pendingRepoPaths.delete(repoPath);
    });
}

export function readProjectRepositoryIdentity(
  workspaceId: string,
  repoPath: string,
): RemoteControlRepositoryIdentity | undefined {
  if (!repoPath) return undefined;
  const entry = entries.get(repoPath);
  if (!entry || Date.now() >= entry.refreshAt) {
    scheduleLookup(workspaceId, repoPath);
  }
  return entry?.repositoryIdentity ?? undefined;
}

export function retainProjectRepositoryRepoPaths(
  repoPaths: ReadonlySet<string>,
): void {
  entries.forEach((_entry, repoPath) => {
    if (!repoPaths.has(repoPath)) entries.delete(repoPath);
  });
  pendingRepoPaths.forEach((repoPath) => {
    if (repoPaths.has(repoPath)) discardedRepoPaths.delete(repoPath);
    else discardedRepoPaths.add(repoPath);
  });
}
