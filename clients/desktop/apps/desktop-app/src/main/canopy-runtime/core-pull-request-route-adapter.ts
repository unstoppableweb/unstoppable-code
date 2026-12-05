import { onGitHubPullRequestInvalidated } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import {
  parsePullRequestId,
  type CorePullRequestHandlers,
} from '@canopy/core-runtime/node/github';
import type { CorePullRequestListResult } from '@canopy/protocol/canopy-core';
import {
  readPullRequestsInDaemon,
  readPullRequestsOnDaemon,
} from '../lib/daemon-pull-request-route';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { ElectronDaemonClient } from './electron-daemon-host';

/** Cursors the daemon minted that a caller may still follow, oldest first. */
const DAEMON_CURSOR_LIMIT = 256;
/** Pull requests dropped here that the daemon has not yet read again. */
const DROPPED_LIMIT = 256;

function githubKeyOf(pullRequestId: string): string | null {
  const identity = parsePullRequestId(pullRequestId);
  return identity === null
    ? null
    : githubKey({ ...identity.github, number: identity.number });
}

function githubKey(ref: {
  owner: string;
  repo: string;
  number: number;
}): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
}

/**
 * The adapter's read handlers, answered by the daemon where selected. The
 * instruction handlers (create, update, merge) are returned unchanged.
 *
 * A list page's cursor is valid only on the host that minted it, so a page
 * the daemon served hands its cursor on to the daemon alone, and any other
 * cursor stays in process. A title search stays in process: the daemon host
 * has no search.
 *
 * The daemon keeps its own pull request cache, and the writes here drop only
 * this process's. So the daemon's next read of a pull request dropped here
 * refreshes from GitHub.
 *
 * Only main's own renderer window is routed, checked on the caller before
 * anything is sent. Remote devices, agent actions and every other caller read
 * in process, so the daemon never answers them under main's session.
 */
export function routePullRequestReadsToDaemon<
  A extends { readonly queries: CorePullRequestHandlers },
>(adapter: A): A {
  const local = adapter.queries;
  const daemonCursors = new Set<string>();
  const dropped = new Map<string, number>();
  let drops = 0;
  onGitHubPullRequestInvalidated((ref) => {
    const key = githubKey(ref);
    dropped.delete(key);
    dropped.set(key, (drops += 1));
    if (dropped.size > DROPPED_LIMIT) {
      const [oldest] = dropped.keys();
      if (oldest !== undefined) dropped.delete(oldest);
    }
  });
  const remember = (result: CorePullRequestListResult): void => {
    if (result.nextCursor === null) return;
    daemonCursors.add(result.nextCursor);
    if (daemonCursors.size > DAEMON_CURSOR_LIMIT) {
      const [oldest] = daemonCursors;
      if (oldest !== undefined) daemonCursors.delete(oldest);
    }
  };
  return {
    ...adapter,
    queries: {
      ...local,
      'core.pullRequest.get': (params, context) => {
        if (!isDaemonRoutableCaller(context.caller))
          return Promise.resolve(
            local['core.pullRequest.get'](params, context),
          );
        const key = githubKeyOf(params.pullRequestId);
        const drop = key === null ? undefined : dropped.get(key);
        return readPullRequestsInDaemon(
          async (session) => {
            const result = await session.query(
              'core.pullRequest.get',
              drop === undefined ? params : { ...params, refresh: true },
              { signal: context.signal },
            );
            if (key !== null && drop !== undefined && dropped.get(key) === drop)
              dropped.delete(key);
            return result;
          },
          () => Promise.resolve(local['core.pullRequest.get'](params, context)),
        );
      },
      'core.pullRequest.list': (params, context) => {
        const inProcess = (): Promise<CorePullRequestListResult> =>
          Promise.resolve(local['core.pullRequest.list'](params, context));
        const onDaemon = async (
          session: ElectronDaemonClient,
        ): Promise<CorePullRequestListResult> => {
          const result = await session.query('core.pullRequest.list', params, {
            signal: context.signal,
          });
          remember(result);
          return result;
        };
        if (
          !isDaemonRoutableCaller(context.caller) ||
          params.query !== undefined
        )
          return inProcess();
        if (params.cursor !== null)
          return daemonCursors.has(params.cursor)
            ? readPullRequestsOnDaemon(onDaemon)
            : inProcess();
        return readPullRequestsInDaemon(onDaemon, inProcess);
      },
      'core.pullRequest.mergeQueue.get': (params, context) =>
        !isDaemonRoutableCaller(context.caller)
          ? Promise.resolve(
              local['core.pullRequest.mergeQueue.get'](params, context),
            )
          : readPullRequestsInDaemon(
              (session) =>
                session.query('core.pullRequest.mergeQueue.get', params, {
                  signal: context.signal,
                }),
              () =>
                Promise.resolve(
                  local['core.pullRequest.mergeQueue.get'](params, context),
                ),
            ),
    },
  };
}
