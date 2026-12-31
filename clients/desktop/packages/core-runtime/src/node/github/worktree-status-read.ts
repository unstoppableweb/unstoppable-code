import {
  CORE_PULL_REQUEST_WORKTREE_STATUS_QUERY_DEFINITIONS,
  CorePullRequestRepoStatusSchema,
  CorePullRequestWorktreeStatusSchema,
  type CorePullRequestWorktreeStatus,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { isValidId } from '../identifiers';
import { githubRepositoryOfRemote } from './daemon-pull-request-host';
import type { PrTrackingReader } from './pr-tracking-snapshot';

const WORKTREE_STATUS_CALLER = 'core.pullRequest.worktreeStatus.read';
const MULTI_REPO_CONCURRENCY = 4;

export interface WorktreePrStatusRepoTarget {
  readonly repoId: string;
  readonly repoName: string;
  readonly repoPath: string;
}

export type ResolvedWorktreePrStatusTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'single'; readonly repo: WorktreePrStatusRepoTarget }
  | {
      readonly kind: 'multi';
      readonly repos: readonly WorktreePrStatusRepoTarget[];
    };

export interface WorktreePrStatusReadHost {
  resolveTarget(
    projectId: string,
    worktreeId: string,
    signal: AbortSignal,
  ): Promise<ResolvedWorktreePrStatusTarget>;
  readCurrentBranch(repoPath: string, signal: AbortSignal): Promise<string>;
  readOriginUrl(repoPath: string, signal: AbortSignal): Promise<string | null>;
  prTrackingReader(): PrTrackingReader | undefined;
  readonly now?: () => Date;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      if (item !== undefined) {
        results[index] = await mapper(item);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function normalizeWorktreeStatus(raw: {
  readonly repos: ReadonlyArray<{
    readonly repoId: string;
    readonly repoName: string;
    readonly status: unknown;
    readonly prLookupAvailable: boolean;
  }>;
  readonly lastCheckedAt: string;
}): CorePullRequestWorktreeStatus | null {
  const parsed = CorePullRequestWorktreeStatusSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const degraded = CorePullRequestWorktreeStatusSchema.safeParse({
    ...raw,
    repos: raw.repos.map((repo) =>
      CorePullRequestRepoStatusSchema.safeParse(repo).success
        ? repo
        : {
            repoId: repo.repoId,
            repoName: repo.repoName,
            status: null,
            prLookupAvailable: false,
          },
    ),
  });
  return degraded.success ? degraded.data : null;
}

async function fetchRepoStatus(
  host: WorktreePrStatusReadHost,
  repo: WorktreePrStatusRepoTarget,
  branch: string,
  signal: AbortSignal,
): Promise<{
  readonly repoId: string;
  readonly repoName: string;
  readonly status: unknown;
  readonly prLookupAvailable: boolean;
}> {
  if (!branch) {
    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      status: null,
      prLookupAvailable: false,
    };
  }
  const originUrl = await host
    .readOriginUrl(repo.repoPath, signal)
    .catch(() => null);
  if (signal.aborted) throw canopyCancelledError();
  const remote = originUrl ? githubRepositoryOfRemote(originUrl) : null;
  if (!remote) {
    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      status: null,
      prLookupAvailable: false,
    };
  }
  const reader = host.prTrackingReader();
  if (!reader) {
    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      status: null,
      prLookupAvailable: false,
    };
  }
  try {
    const trackingData = await reader.fetchRepoPrTrackingDataForRemote(
      remote,
      branch,
      {
        priority: 'high',
        caller: WORKTREE_STATUS_CALLER,
        signal,
      },
    );
    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      status: trackingData.status ?? null,
      prLookupAvailable: trackingData.remote !== null,
    };
  } catch {
    if (signal.aborted) throw canopyCancelledError();
    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      status: null,
      prLookupAvailable: false,
    };
  }
}

export async function readWorktreePrStatus(
  host: WorktreePrStatusReadHost,
  params: { readonly projectId: string; readonly worktreeId: string },
  signal: AbortSignal,
): Promise<CorePullRequestWorktreeStatus | null> {
  if (signal.aborted) throw canopyCancelledError();
  const target = await host.resolveTarget(
    params.projectId,
    params.worktreeId,
    signal,
  );
  if (signal.aborted) throw canopyCancelledError();
  const now = host.now ?? ((): Date => new Date());

  if (target.kind === 'none') {
    return null;
  }

  if (target.kind === 'multi') {
    if (target.repos.length === 0) return null;
    const repos = await mapWithConcurrency(
      target.repos,
      MULTI_REPO_CONCURRENCY,
      async (repo) => {
        const branch = await host
          .readCurrentBranch(repo.repoPath, signal)
          .catch(() => '');
        if (signal.aborted) throw canopyCancelledError();
        return fetchRepoStatus(host, repo, branch, signal);
      },
    );
    if (signal.aborted) throw canopyCancelledError();
    return normalizeWorktreeStatus({
      repos,
      lastCheckedAt: now().toISOString(),
    });
  }

  const branch = await host
    .readCurrentBranch(target.repo.repoPath, signal)
    .catch(() => null);
  if (signal.aborted) throw canopyCancelledError();
  if (branch === '') return null;
  const repoResult = await fetchRepoStatus(
    host,
    target.repo,
    branch ?? '',
    signal,
  );
  if (signal.aborted) throw canopyCancelledError();
  return normalizeWorktreeStatus({
    repos: [repoResult],
    lastCheckedAt: now().toISOString(),
  });
}

export function createCorePullRequestWorktreeStatusModule(
  host: WorktreePrStatusReadHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest.worktreeStatus',
    plane: 'core',
    definitions: {
      queries: CORE_PULL_REQUEST_WORKTREE_STATUS_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.pullRequest.worktreeStatus.read': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop reads its worktree pull request status.',
            );
          if (!isValidId(params.projectId))
            throw canopyInvalidArgumentError(
              'Invalid projectId: must be lowercase alphanumeric with hyphens',
            );
          if (!isValidId(params.worktreeId))
            throw canopyInvalidArgumentError(
              'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
            );
          if (context.signal.aborted) throw canopyCancelledError();
          const status = await readWorktreePrStatus(
            host,
            params,
            context.signal,
          );
          if (context.signal.aborted) throw canopyCancelledError();
          return { status };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
