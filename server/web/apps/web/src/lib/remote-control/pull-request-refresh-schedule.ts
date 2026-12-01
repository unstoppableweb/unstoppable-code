// ---------------------------------------------------------------------------
// The cadence of a cloud worktree's PR refresh (REG-3025). Browser-only.
//
// Once on start, then on desktop's cadence while the page is visible (every
// minute while checks run, every two once they settle; REG-3026), and once
// more whenever the page becomes visible again. A failure waits for the next
// tick: the browser-side PR state already pauses a rate-limited worktree.
// ---------------------------------------------------------------------------

import type { RemoteControlPrStatusEntity } from '@/components/remote-control/remote-control-types';

/** How often a visible worktree refreshes while checks run (ETag reads). */
export const CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS = 60_000;
/** How often an open PR with settled checks refreshes. */
export const CLOUD_PULL_REQUEST_SETTLED_REFRESH_INTERVAL_MS = 120_000;

interface PullRequestFields {
  readonly state?: string;
  readonly checkStatus?: string;
  readonly checkDetails?: readonly { readonly status: string }[];
}

/** Desktop's tiers (`github-poller.ts`), minus its 300 s one. */
export function pullRequestRefreshIntervalMs(
  status: RemoteControlPrStatusEntity | undefined,
): number {
  const prs: (PullRequestFields | null | undefined)[] = [
    status,
    ...(status?.repos ?? []).map((repo) => repo.status),
  ];
  let open = false;
  for (const pr of prs) {
    if (pr?.state !== 'open' && pr?.state !== 'draft') continue;
    open = true;
    if (
      pr.checkStatus === 'pending' ||
      pr.checkDetails?.some((check) => check.status === 'pending') === true
    ) {
      return CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS;
    }
  }
  // shortcut: no 300 s tier; a worktree without an open PR keeps 60 s because this read also carries the header's git sample (desktop has separate git watchers), upgrade when web gets its own git refresh.
  return open
    ? CLOUD_PULL_REQUEST_SETTLED_REFRESH_INTERVAL_MS
    : CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS;
}

export interface PullRequestRefreshTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

/** The page's visibility, as `document` reports it. */
export interface PageVisibility {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/**
 * Starts refreshing `target` and returns the function that stops it. `refresh`
 * and `interval` are read on every tick, so a caller may swap the refresh or
 * change the cadence without restarting.
 */
export function startPullRequestRefresh(
  target: PullRequestRefreshTarget,
  refresh: () => (args: PullRequestRefreshTarget) => Promise<void>,
  page: PageVisibility = document,
  interval: () => number = () => CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS,
): () => void {
  const run = (): void => {
    if (page.visibilityState !== 'visible') return;
    void refresh()(target).catch((): undefined => undefined);
  };
  run();
  const tick = (): void => {
    run();
    timer = setTimeout(tick, interval());
  };
  let timer = setTimeout(tick, interval());
  page.addEventListener('visibilitychange', run);
  return (): void => {
    clearTimeout(timer);
    page.removeEventListener('visibilitychange', run);
  };
}
