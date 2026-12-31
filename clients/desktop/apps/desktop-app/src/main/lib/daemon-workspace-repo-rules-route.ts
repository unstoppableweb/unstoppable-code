import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { REPO_RULES_OUTCOME_UNKNOWN_MESSAGE } from '@canopy/core-runtime/node/workspace/workspace-repo-rules';
import {
  CANOPY_NOT_ADMITTED_CODE,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import type { RepoRulesApplyResponse } from '@canopy/protocol/repo-rules';
import { hostPlatform, payloadOf } from './daemon-workspace-metadata-route';
import type {
  DaemonRepoRulesQuery,
  DaemonWorkspaceRepoRulesClient,
  DaemonWorkspaceRepoRulesRoute,
  DaemonWorkspaceRepoRulesRouteOptions,
} from './daemon-workspace-repo-rules-types';

export type {
  DaemonRepoRulesQuery,
  DaemonWorkspaceRepoRulesClient,
  DaemonWorkspaceRepoRulesRoute,
  DaemonWorkspaceRepoRulesRouteOptions,
} from './daemon-workspace-repo-rules-types';

export const DAEMON_WORKSPACE_REPO_RULES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const APPLY = 'core.workspace.repoRules.apply';

const UNAVAILABLE_MESSAGE = 'Editor setup is unavailable right now. Try again.';
const REVIEW_EXPIRED_MESSAGE =
  'This review is unavailable or expired. Scan again.';
const MAX_REVIEWS = 8;
const REVIEW_TTL_MS = 10 * 60 * 1000;

function typed(payload: CanopyErrorPayload): CanopyOperationError {
  return new CanopyOperationError(payload, new Error(payload.message));
}

function unavailable(
  retry: 'same_request' | 'never' = 'same_request',
): CanopyOperationError {
  return typed({
    kind: 'unavailable',
    message: UNAVAILABLE_MESSAGE,
    retry: { kind: retry },
  });
}

function reviewExpired(): CanopyOperationError {
  return typed({
    kind: 'failed_precondition',
    code: 'core.workspace.repoRules.reviewExpired',
    message: REVIEW_EXPIRED_MESSAGE,
    retry: { kind: 'never' },
  });
}

const REFUSED_BEFORE_DISPATCH: ReadonlySet<CanopyErrorPayload['kind']> =
  new Set([
    'invalid_argument',
    'unauthenticated',
    'permission_denied',
    'capability_unavailable',
  ]);

function applyRefusal(payload: CanopyErrorPayload): boolean {
  return (
    payload.code !== undefined || REFUSED_BEFORE_DISPATCH.has(payload.kind)
  );
}

function refusedBeforeAdmission(payload: CanopyErrorPayload): boolean {
  return payload.code === CANOPY_NOT_ADMITTED_CODE;
}

function readRefusal(payload: CanopyErrorPayload): boolean {
  return (
    applyRefusal(payload) ||
    (payload.kind === 'resource_exhausted' &&
      payload.retry.kind === 'same_request')
  );
}

export function createDaemonWorkspaceRepoRulesRoute(
  options: DaemonWorkspaceRepoRulesRouteOptions,
): DaemonWorkspaceRepoRulesRoute {
  const platform = hostPlatform();
  const selected =
    platform !== null &&
    DAEMON_WORKSPACE_REPO_RULES_PLATFORMS[platform] === true;
  const reviews = new Map<string, { window: string; expires: number }>();

  const prune = (): void => {
    for (const [scanId, review] of Array.from(reviews))
      if (review.expires <= Date.now()) reviews.delete(scanId);
    while (reviews.size > MAX_REVIEWS) {
      const oldest = reviews.keys().next().value;
      if (oldest === undefined) break;
      reviews.delete(oldest);
    }
  };
  const owned = (scanId: string | undefined, window: string): void => {
    if (scanId === undefined) return;
    prune();
    if (reviews.get(scanId)?.window !== window) throw reviewExpired();
  };

  const retryOf = (
    operation: DaemonRepoRulesQuery | typeof APPLY,
  ): 'same_request' | 'never' =>
    operation === APPLY ? 'never' : 'same_request';
  const offline = (operation: DaemonRepoRulesQuery | typeof APPLY): void => {
    if (!selected || options.reachable?.() === false)
      throw unavailable(retryOf(operation));
  };

  async function connect(
    operation: DaemonRepoRulesQuery | typeof APPLY,
  ): Promise<DaemonWorkspaceRepoRulesClient> {
    const retry = retryOf(operation);
    offline(operation);
    let client: DaemonWorkspaceRepoRulesClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) options.onUnreachable?.(reason);
      throw unavailable(retry);
    }
    if (!client.manifest.has('operations', operation)) throw unavailable(retry);
    return client;
  }

  function answer(
    error: unknown,
    kept: (payload: CanopyErrorPayload) => boolean,
    unknown: () => CanopyOperationError,
  ): never {
    const payload = payloadOf(error);
    throw payload !== null && kept(payload) ? typed(payload) : unknown();
  }

  async function read<Result>(
    operation: DaemonRepoRulesQuery,
    send: (client: DaemonWorkspaceRepoRulesClient) => Promise<Result>,
  ): Promise<Result> {
    const client = await connect(operation);
    try {
      return await send(client);
    } catch (error) {
      return answer(error, readRefusal, unavailable);
    }
  }

  return {
    async scan(params, window) {
      const result = await read('core.workspace.repoRules.scan', (client) =>
        client.query('core.workspace.repoRules.scan', params, {
          signal: client.signal,
        }),
      );
      prune();
      reviews.set(result.scanId, {
        window,
        expires: Date.now() + REVIEW_TTL_MS,
      });
      prune();
      return result;
    },
    async preview(params, window) {
      offline('core.workspace.repoRules.preview');
      owned(params.scanId, window);
      return read('core.workspace.repoRules.preview', (client) =>
        client.query('core.workspace.repoRules.preview', params, {
          signal: client.signal,
        }),
      );
    },
    status(params) {
      return read('core.workspace.repoRules.status', (client) =>
        client.query('core.workspace.repoRules.status', params, {
          signal: client.signal,
        }),
      );
    },
    check(params) {
      return read('core.workspace.repoRules.check', (client) =>
        client.query('core.workspace.repoRules.check', params, {
          signal: client.signal,
        }),
      );
    },
    compose(params) {
      return read('core.workspace.repoRules.compose', (client) =>
        client.query('core.workspace.repoRules.compose', params, {
          signal: client.signal,
        }),
      );
    },
    presence(params) {
      return read('core.workspace.repoRules.presence', (client) =>
        client.query('core.workspace.repoRules.presence', params, {
          signal: client.signal,
        }),
      );
    },
    async apply(params, window) {
      offline(APPLY);
      owned(params.scanId, window);
      const client = await connect(APPLY);
      let result: RepoRulesApplyResponse;
      try {
        result = await client.instruction(
          'core.workspace.repoRules.apply',
          params,
          { signal: client.signal },
        );
      } catch (error) {
        const payload = payloadOf(error);
        if (payload !== null && refusedBeforeAdmission(payload))
          throw unavailable('never');
        return answer(error, applyRefusal, () =>
          typed({
            kind: 'unavailable',
            code: 'core.workspace.repoRules.outcomeUnknown',
            message: REPO_RULES_OUTCOME_UNKNOWN_MESSAGE,
            retry: { kind: 'never' },
          }),
        );
      }
      if (params.scanId !== undefined) reviews.delete(params.scanId);
      return result;
    },
  };
}

let active: DaemonWorkspaceRepoRulesRoute | null = null;

export function registerDaemonWorkspaceRepoRulesRoute(
  route: DaemonWorkspaceRepoRulesRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

let unregistered: DaemonWorkspaceRepoRulesRoute | null = null;

export function daemonWorkspaceRepoRulesRoute(): DaemonWorkspaceRepoRulesRoute {
  return (
    active ??
    (unregistered ??= createDaemonWorkspaceRepoRulesRoute({
      reachable: () => false,
      session: () => Promise.reject(unavailable()),
      unreachableReason: () => null,
    }))
  );
}
