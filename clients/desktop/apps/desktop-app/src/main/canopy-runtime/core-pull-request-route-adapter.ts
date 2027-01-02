import { onGitHubPullRequestInvalidated } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import { parsePullRequestId } from '@canopy/core-runtime/node/github/pull-request-ids';
import { readPullRequestsInDaemon } from '../lib/daemon-pull-request-route';
import { writePullRequestLifecycleOnDaemon } from '../lib/daemon-pull-request-write-route';
import type {
  DesktopPullRequestHandlers,
  DesktopPullRequestInstructionHandlers,
} from './core-pull-request-adapter';
import { isDaemonRoutableCaller } from './daemon-routable-caller';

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

export function routePullRequestReadsToDaemon<
  A extends { readonly queries: DesktopPullRequestHandlers },
>(adapter: A): A {
  const local = adapter.queries;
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

export function routePullRequestLifecycleWritesToDaemon<
  A extends { readonly instructions: DesktopPullRequestInstructionHandlers },
>(
  adapter: A,
): Omit<A, 'instructions'> & {
  readonly instructions: DesktopPullRequestInstructionHandlers;
} {
  const local = adapter.instructions;
  return {
    ...adapter,
    instructions: {
      ...local,
      'core.pullRequest.close': (params, context) =>
        writePullRequestLifecycleOnDaemon(
          'core.pullRequest.close',
          params.pullRequestId,
          (session) =>
            session.instruction('core.pullRequest.close', params, {
              signal: session.signal,
              metadata: context.metadata,
            }),
          () =>
            Promise.resolve(local['core.pullRequest.close'](params, context)),
          context.metadata?.idempotencyKey,
        ),
    },
  };
}
