/** A paired task's refreshes queue this computer's poll once per window (CAN-7778). */
const PAIRED_PR_REFRESH_WINDOW_MS = 15_000;
const BOUND = 512;
// Known-PR answers whether this computer knows a pull request; it isn't held.
const THROTTLED: ReadonlySet<string> = new Set([
  'github:request-refresh',
  'github:request-fast-refresh',
]);

// By task, so reconnects and other controllers share it.
const lastRefreshAt = new Map<string, number>();

/** The task a paired pull request refresh or status push names, if any. */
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

/** The task a held kind of paired refresh names; null for any other call. */
export function pairedPullRequestRefreshTask(
  channel: string,
  args: readonly unknown[],
): string | null {
  return THROTTLED.has(channel) ? pairedPullRequestTaskKey(args) : null;
}

/** Records a session's refreshed task, bounded like the throttle: oldest first. */
export function rememberPairedRefresh(
  refreshed: Set<string>,
  task: string,
): void {
  refreshed.delete(task);
  refreshed.add(task);
  const oldest = refreshed.values().next().value;
  if (refreshed.size > BOUND && oldest !== undefined) refreshed.delete(oldest);
}

/** Whether a paired task's pull request refresh comes too soon to run. */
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
  // A hard bound: the oldest task goes first.
  const oldest = lastRefreshAt.keys().next().value;
  if (lastRefreshAt.size > BOUND && oldest !== undefined)
    lastRefreshAt.delete(oldest);
  return false;
}
