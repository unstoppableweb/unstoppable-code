import { onGitHubPullRequestInvalidated } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import { parsePullRequestId } from '@canopy/core-runtime/node/github/pull-request-ids';
import {
  type CorePullRequestHandlers,
  type CorePullRequestInstructionHandlers,
} from '@canopy/core-runtime/node/github/core-pull-request';
import type {
  CanopyInstructionParams,
  CorePullRequest,
  CorePullRequestListResult,
} from '@canopy/protocol/canopy-core';
import {
  readPullRequestsInDaemon,
  readPullRequestsOnDaemon,
} from '../lib/daemon-pull-request-route';
import { writePullRequestLifecycleOnDaemon } from '../lib/daemon-pull-request-write-route';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { DaemonPullRequestWriteOperation } from '../lib/daemon-pull-request-write-route';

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

/**
 * Routes `core.pullRequest.close` and `.reopen` to the daemon for every
 * caller main admitted (CAN-9912; CAN-9913 R1). A latched or unreachable
 * daemon refuses as `unavailable` when the route fails closed. Only an
 * unselected host, a write the daemon does not advertise to this peer, and
 * its no-credential or not-sent refusal write in process. Any other refusal
 * is the answer.
 *
 * Merge is not routed here: `dispatchedPullRequestMerge` sends a window's
 * merge through the pull request write route before its in-process
 * projection, which this adapter then serves in process (CAN-9912).
 *
 * Metadata writes use the same session and preserve the incoming key. A sent
 * metadata write is never retried in process, including pre-mutation refusals.
 */
export function routePullRequestLifecycleWritesToDaemon<
  A extends { readonly instructions: CorePullRequestInstructionHandlers },
>(
  adapter: A,
): Omit<A, 'instructions'> & {
  readonly instructions: CorePullRequestInstructionHandlers;
} {
  const local = adapter.instructions;
  const write =
    <P extends CanopyInstructionParams<DaemonPullRequestWriteOperation>>(
      operation: DaemonPullRequestWriteOperation,
      inProcess: (
        params: P,
        context: CanopyHandlerContext,
      ) => CorePullRequest | Promise<CorePullRequest>,
    ): ((
      params: P,
      context: CanopyHandlerContext,
    ) => Promise<CorePullRequest>) =>
    (params, context) =>
      // DEBT(R1, CAN-9913): main forwards every caller its dispatcher admitted
      // (window, relay, Remote Control, agent action, wire) on its own
      // proven-peer session; remove before Dec 24, once callers bind their
      // own daemon identity.
      writePullRequestLifecycleOnDaemon(
        operation,
        params.pullRequestId,
        (session) =>
          session.instruction(operation, params, {
            signal: session.signal,
            metadata: context.metadata,
          }),
        () => Promise.resolve(inProcess(params, context)),
        context.metadata?.idempotencyKey,
      );
  return {
    ...adapter,
    instructions: {
      ...local,
      'core.pullRequest.close': write(
        'core.pullRequest.close',
        local['core.pullRequest.close'],
      ),
      'core.pullRequest.reopen': write(
        'core.pullRequest.reopen',
        local['core.pullRequest.reopen'],
      ),
      'core.pullRequest.labels.replace': write(
        'core.pullRequest.labels.replace',
        local['core.pullRequest.labels.replace'],
      ),
      'core.pullRequest.reviewers.request': write(
        'core.pullRequest.reviewers.request',
        local['core.pullRequest.reviewers.request'],
      ),
    },
  };
}
