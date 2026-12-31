import type { RemoteControlPrStatusEntity } from '@/components/remote-control/remote-control-types';

export const CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS = 60_000;
export const CLOUD_PULL_REQUEST_SETTLED_REFRESH_INTERVAL_MS = 120_000;

interface PullRequestFields {
  readonly state?: string;
  readonly checkStatus?: string;
  readonly checkDetails?: readonly { readonly status: string }[];
}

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
  return open
    ? CLOUD_PULL_REQUEST_SETTLED_REFRESH_INTERVAL_MS
    : CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS;
}

export interface PullRequestRefreshTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

export interface PageVisibility {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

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
