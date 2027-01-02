const PAIRED_PR_REFRESH_WINDOW_MS = 15_000;
const BOUND = 512;
const THROTTLED: ReadonlySet<string> = new Set([
  'github:request-refresh',
  'github:request-fast-refresh',
]);

const lastRefreshAt = new Map<string, number>();

export function pairedPullRequestTaskKey(
  args: readonly unknown[],
): string | null {
  const request: unknown = args[0];
  return typeof request === 'object' &&
    request !== null &&
    'projectId' in request &&
    'worktreeId' in request
    ? `${String(request.projectId)}/${String(request.worktreeId)}`
    : null;
}

export function pairedPullRequestRefreshTask(
  channel: string,
  args: readonly unknown[],
): string | null {
  return THROTTLED.has(channel) ? pairedPullRequestTaskKey(args) : null;
}

export function rememberPairedRefresh(
  refreshed: Set<string>,
  task: string,
): void {
  refreshed.delete(task);
  refreshed.add(task);
  const oldest = refreshed.values().next().value;
  if (refreshed.size > BOUND && oldest !== undefined) refreshed.delete(oldest);
}

export function pairedPullRequestRefreshThrottled(
  channel: string,
  args: readonly unknown[],
  now = Date.now(),
): boolean {
  const key = pairedPullRequestRefreshTask(channel, args);
  if (key === null) return false;
  const last = lastRefreshAt.get(key);
  if (last !== undefined && now - last < PAIRED_PR_REFRESH_WINDOW_MS)
    return true;
  lastRefreshAt.delete(key);
  lastRefreshAt.set(key, now);
  const oldest = lastRefreshAt.keys().next().value;
  if (lastRefreshAt.size > BOUND && oldest !== undefined)
    lastRefreshAt.delete(oldest);
  return false;
}
