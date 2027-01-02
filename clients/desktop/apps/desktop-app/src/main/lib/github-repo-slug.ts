import type { RepoSlug } from '@canopy/desktop-shared/types';
import type { WorkerGitRemoteOrigin } from '@canopy/protocol/canopy-core';
import { getRemoteUrl } from './git';
import { parseGitHubRemote } from './github-pr';
import { remoteUrlOfRemoteOrigin } from './github-remote-origin';

const REPO_SLUG_CACHE_TTL_MS = 5 * 60_000;

interface RepoSlugCacheEntry {
  slug: RepoSlug | null;
  cachedAt: number;
}

const repoSlugCache = new Map<string, RepoSlugCacheEntry>();
const latestRepoSlugRead = new Map<string, number>();
let repoSlugReadSequence = 0;

export async function getRepoSlugForRepoPath(
  repoPath: string,
  readRemoteUrl: (repoPath: string) => Promise<string | null> = getRemoteUrl,
  fresh = false,
): Promise<RepoSlug | null> {
  return getCachedRepoSlug(
    repoPath,
    async (path) => repoSlugOfRemoteUrl(await readRemoteUrl(path)),
    fresh,
  );
}

export async function getCachedRepoSlug(
  repoPath: string,
  readSlug: (repoPath: string) => Promise<RepoSlug | null>,
  fresh = false,
): Promise<RepoSlug | null> {
  const cached = fresh ? undefined : repoSlugCache.get(repoPath);
  if (cached && Date.now() - cached.cachedAt < REPO_SLUG_CACHE_TTL_MS) {
    return cached.slug;
  }

  const read = ++repoSlugReadSequence;
  latestRepoSlugRead.set(repoPath, read);
  const isNewestRead = (): boolean => latestRepoSlugRead.get(repoPath) === read;
  try {
    const slug = await readSlug(repoPath);
    if (isNewestRead()) {
      repoSlugCache.set(repoPath, { slug, cachedAt: Date.now() });
    }
    return slug;
  } catch (error: unknown) {
    if (fresh && isNewestRead()) repoSlugCache.delete(repoPath);
    throw error;
  } finally {
    if (isNewestRead()) latestRepoSlugRead.delete(repoPath);
  }
}

export function repoSlugOfRemoteUrl(remoteUrl: string | null): RepoSlug | null {
  const remote = remoteUrl ? parseGitHubRemote(remoteUrl) : null;
  return remote ? { owner: remote.owner, repo: remote.repo } : null;
}

export function repoSlugOfRemoteOrigin(
  origin: WorkerGitRemoteOrigin,
): RepoSlug | null {
  return repoSlugOfRemoteUrl(remoteUrlOfRemoteOrigin(origin));
}
