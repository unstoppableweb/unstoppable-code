import { getGitHubOwnerAvatarUrl } from '@canopy/desktop-shared/lib/github-owner-avatar';
import { getRemoteUrlStrict } from '../lib/git';
import { scheduleDesktopStructureChanged } from './desktop-structure-signal';
import { allowsAutomaticCall } from '../local-only/policy';

export const PROJECT_AVATAR_REFRESH_MS = 10 * 60_000;
export const PROJECT_AVATAR_RETRY_MS = 30_000;

interface ProjectAvatarEntry {
  readonly avatarUrl: string | null;
  readonly refreshAt: number;
}

type ProjectAvatarLookup =
  | { readonly status: 'resolved'; readonly avatarUrl: string | null }
  | { readonly status: 'failed' };

const entries = new Map<string, ProjectAvatarEntry>();
const pendingRepoPaths = new Set<string>();
const discardedRepoPaths = new Set<string>();
let lookupQueue: Promise<void> = Promise.resolve();

async function lookUpAvatarUrl(repoPath: string): Promise<ProjectAvatarLookup> {
  try {
    const remoteUrl = await getRemoteUrlStrict(repoPath);
    return {
      status: 'resolved',
      avatarUrl: remoteUrl ? getGitHubOwnerAvatarUrl(remoteUrl) : null,
    };
  } catch {
    return { status: 'failed' };
  }
}

function recordLookup(repoPath: string, lookup: ProjectAvatarLookup): void {
  if (discardedRepoPaths.delete(repoPath)) return;
  const previousAvatarUrl = entries.get(repoPath)?.avatarUrl ?? null;
  if (lookup.status === 'failed') {
    entries.set(repoPath, {
      avatarUrl: previousAvatarUrl,
      refreshAt: Date.now() + PROJECT_AVATAR_RETRY_MS,
    });
    return;
  }
  entries.set(repoPath, {
    avatarUrl: lookup.avatarUrl,
    refreshAt: Date.now() + PROJECT_AVATAR_REFRESH_MS,
  });
  if (previousAvatarUrl !== lookup.avatarUrl) {
    scheduleDesktopStructureChanged('structural.project-avatar');
  }
}

function scheduleLookup(repoPath: string): void {
  if (pendingRepoPaths.has(repoPath)) return;
  pendingRepoPaths.add(repoPath);
  discardedRepoPaths.delete(repoPath);
  lookupQueue = lookupQueue
    .then(async (): Promise<void> => {
      recordLookup(repoPath, await lookUpAvatarUrl(repoPath));
    })
    .catch(() => undefined)
    .finally(() => {
      pendingRepoPaths.delete(repoPath);
    });
}

export function readProjectAvatarUrl(repoPath: string): string | undefined {
  if (!allowsAutomaticCall('avatars.project-cache')) return undefined;
  const entry = entries.get(repoPath);
  if (!entry || Date.now() >= entry.refreshAt) {
    scheduleLookup(repoPath);
  }
  return entry?.avatarUrl ?? undefined;
}

export function retainProjectAvatarRepoPaths(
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
