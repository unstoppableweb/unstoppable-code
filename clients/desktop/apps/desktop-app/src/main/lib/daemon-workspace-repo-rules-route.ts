import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  isRepoRulesLocalCaller,
  REPO_RULES_LOCAL_ONLY_MESSAGE,
  REPO_RULES_OUTCOME_UNKNOWN_MESSAGE,
} from '@canopy/core-runtime/node/workspace/workspace-repo-rules';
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

/**
 * `core.workspace.repoRules.*` on the daemon (CAN-9912). The daemon is the
 * only writer of `workspace_repo_rules` and holds the review sessions, so
 * every scan, preview, status, check and apply goes there, on main's own
 * session, after main's local-only gate, and so do compose, the session
 * read a new chat starts with (`repo-rules/host.ts`), and presence,
 * Settings' editor setup hint (`editor-setup:presence`). Nothing runs in
 * process: an unselected host, a latched or unreachable daemon, or a daemon
 * that does not offer the operation answers `unavailable` without sending.
 *
 * The daemon sees one caller, main's session, so main keeps each review bound
 * to the window that scanned it: a preview or apply naming another window's
 * review is refused as expired, as the in-process policy refused it.
 */

/**
 * Which hosts send repository rules to the daemon: every one. The daemon
 * offers them only to the launching desktop's proven peer, which Windows main
 * is too since its spawns carry the owner credential (CAN-5771 D19).
 */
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
/** As the policy: at most eight live reviews, each for ten minutes. */
const MAX_REVIEWS = 8;
const REVIEW_TTL_MS = 10 * 60 * 1000;

/** A typed error whose runtime cause carries the message IPC rethrows. */
function typed(payload: CanopyErrorPayload): CanopyOperationError {
  return new CanopyOperationError(payload, new Error(payload.message));
}

/**
 * Nothing was sent, or a read was lost: a read may be retried with the same
 * request. Apply is never replayed (CoreWorkspaceRepoRulesApplyErrorSchema
 * admits only `never` and `after_refresh`), even when nothing was sent.
 */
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

/**
 * Kinds the daemon refuses a call with before dispatching it. A code-free
 * `not_found` or `failed_precondition` can end an admitted call whose lease
 * expired or moved, and a draining daemon's `unavailable` looks like a
 * dropped connection, so neither proves the call did nothing.
 */
const REFUSED_BEFORE_DISPATCH: ReadonlySet<CanopyErrorPayload['kind']> =
  new Set([
    'invalid_argument',
    'unauthenticated',
    'permission_denied',
    'capability_unavailable',
  ]);

/** The handler's coded refusal, or one made before dispatch. */
function applyRefusal(payload: CanopyErrorPayload): boolean {
  return (
    payload.code !== undefined || REFUSED_BEFORE_DISPATCH.has(payload.kind)
  );
}

/**
 * An apply the daemon refused before admitting it, so nothing was saved: a
 * closed or draining runtime, or a connection without a live lease. The
 * apply error schema declares the runtime's code for it, and the contract
 * branches on kind and code only (repoRules.apply.md "Errors"); the same
 * words without the code may end an admitted call, so they prove nothing.
 */
function refusedBeforeAdmission(payload: CanopyErrorPayload): boolean {
  return payload.code === CANOPY_NOT_ADMITTED_CODE;
}

/** As apply, plus an overloaded daemon's own same-request retry. */
function readRefusal(payload: CanopyErrorPayload): boolean {
  return (
    applyRefusal(payload) ||
    (payload.kind === 'resource_exhausted' &&
      payload.retry.kind === 'same_request')
  );
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorkspaceRepoRulesRoute(
  options: DaemonWorkspaceRepoRulesRouteOptions,
): DaemonWorkspaceRepoRulesRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_WORKSPACE_REPO_RULES_PLATFORMS[platform] === true;
  const now = options.now ?? Date.now;
  /** Each live review's scanning window, oldest first. */
  const reviews = new Map<string, { window: string; expires: number }>();

  const prune = (): void => {
    for (const [scanId, review] of Array.from(reviews))
      if (review.expires <= now()) reviews.delete(scanId);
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
  /** No host or a latched daemon: answered before any review check. */
  const offline = (operation: DaemonRepoRulesQuery | typeof APPLY): void => {
    if (!selected || options.reachable?.() === false)
      throw unavailable(retryOf(operation));
  };

  /**
   * Opens main's session and checks the daemon offers `operation`; nothing
   * is sent yet, so every failure here is a plain `unavailable`.
   */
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

  /**
   * A refusal `kept` names keeps its payload. Anything else, including the
   * client's own cancelled, deadline or closed-connection errors, is
   * `unknown`.
   */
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
      reviews.set(result.scanId, { window, expires: now() + REVIEW_TTL_MS });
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
        // Refused before admission: nothing ran, so nothing was saved.
        const payload = payloadOf(error);
        if (payload !== null && refusedBeforeAdmission(payload))
          throw unavailable('never');
        // A lost answer after the send may have saved the policy. It is
        // never sent again: the review may already be consumed.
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

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorkspaceRepoRulesRoute(
  route: DaemonWorkspaceRepoRulesRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/**
 * Without a registration no daemon is reachable: every operation rejects as
 * `unavailable`, with the same per-operation retry as an unsent request.
 * Built on first use with no platform, so loading this module reads no host
 * state.
 */
let unregistered: DaemonWorkspaceRepoRulesRoute | null = null;

/** The registered route, or one that answers every operation `unavailable`. */
export function daemonWorkspaceRepoRulesRoute(): DaemonWorkspaceRepoRulesRoute {
  return (
    active ??
    (unregistered ??= createDaemonWorkspaceRepoRulesRoute({
      platform: null,
      reachable: () => false,
      session: () => Promise.reject(unavailable()),
      unreachableReason: () => null,
    }))
  );
}

// Authority-mode relay methods still pass through the dispatcher's grant
// and schema checks. A renderer principal must never inherit main's session.
export function localRepoRulesHandler<Params, Result>(
  select: (
    route: DaemonWorkspaceRepoRulesRoute,
  ) => (params: Params, window: string) => Promise<Result>,
): (params: Params, context: CanopyHandlerContext) => Promise<Result> {
  return async (params, { caller }) => {
    if (!isRepoRulesLocalCaller(caller))
      throw typed({
        kind: 'permission_denied',
        code: 'core.workspace.repoRules.localOnly',
        message: REPO_RULES_LOCAL_ONLY_MESSAGE,
        retry: { kind: 'never' },
      });
    return select(daemonWorkspaceRepoRulesRoute())(
      params,
      caller.clientInstanceId,
    );
  };
}
