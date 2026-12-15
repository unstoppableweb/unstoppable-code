import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  BranchListRevisionMismatch,
  CHANGED_FILES,
  untilAborted,
  type DaemonGitQueryClient,
  type DaemonGitRoute,
  type DaemonGitRouteOptions,
  type DaemonGitRouteRequest,
} from './daemon-git-route';
import type { CanopyQueryOptions } from '@canopy/core-runtime';
import type {
  WorkerGitRemoteGetParams,
  WorkerGitExecutableGetResult,
  WorkerGitRemoteGetResult,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from './electron-daemon-connection';
import type { DaemonRouteReason } from './daemon-route-telemetry';

/**
 * A selected window Git read fails closed during a daemon outage (CAN-9913).
 * Watch the inputs before the route normalizes transport errors. Only a
 * reached daemon's revision or diff limitations can trigger a local retry.
 */
export interface DaemonGitReachability {
  /** Includes the W5 restart window. */
  readonly isLatched: () => boolean;
  /** Report the loss to the shared health service without replaying the read. */
  readonly noteFallback: (reason: BackgroundServiceUnreachableReason) => void;
}

/** The route inputs this layer watches. */
export interface DaemonGitRouteInputs {
  readonly hostContext: DaemonGitRouteOptions['hostContext'];
  readonly connections: DaemonGitRouteOptions['connections'];
  readonly repositoryPath: NonNullable<DaemonGitRouteOptions['repositoryPath']>;
}

export interface ReachableDaemonGitRouteOptions {
  readonly inputs: DaemonGitRouteInputs;
  readonly reachability: DaemonGitReachability;
  readonly createRoute: (inputs: DaemonGitRouteInputs) => DaemonGitRoute;
  readonly record: (reason: DaemonRouteReason<'git_reads'>) => void;
  /** This app's build, compared with the attached daemon's `buildVersion`; unknown never skews. */
  readonly appVersion: string | undefined;
}

interface Attempt {
  /** The route took its first daemon step: it selected the daemon. */
  selected: boolean;
  outage: BackgroundServiceUnreachableReason | 'latched' | 'lease' | null;
  client: { readonly signal: AbortSignal } | null;
  /** A reached daemon answered with a refusal. */
  answered: boolean;
  result: boolean;
  compatibility:
    | 'version_skew'
    | 'object_missing'
    | 'read_timed_out'
    | 'too_large'
    | null;
}

/** Only these reads support an older daemon refusing the requested revision. */
const VERSIONED_READS: ReadonlySet<string> = new Set([
  'worker.git.diff.get',
  'worker.git.mergeBase.get',
  'worker.git.branch.publication.get',
  // An older build refuses revision 2's `revision` (CAN-9905).
  'worker.git.executable.get',
]);

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.git.daemonUnavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
    details: { effects: 'none' },
  });
}

/** The caller, its document or a deadline ended it: never a fallback. */
function endedByCaller(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'cancelled' ||
      error.payload.kind === 'deadline_exceeded')
  );
}

/** One daemon instance: a restarted daemon has a new epoch. */
function instanceOf(client: DaemonGitQueryClient): string | null {
  return client.identity
    ? `${client.identity.runtimeId}\0${client.identity.daemonEpoch}`
    : null;
}

function payloadOf(error: unknown): CanopyOperationError['payload'] | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function isLeaseRefusal(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

/** Revision 3's answer cap refusal (worker-git-diff.ts tooLarge), which has no code. */
function overAnswerCap(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'resource_exhausted' &&
    payload.retry.kind === 'after_refresh' &&
    payload.retry.resource === 'repository'
  );
}

/**
 * An older build rejects revision 3 at schema validation (`invalid_argument`)
 * or as unserved (`capability_unavailable`); the same build never does.
 */
function refusesThisRevision(
  client: DaemonGitQueryClient,
  error: unknown,
  appVersion: string | undefined,
): boolean {
  const kind = payloadOf(error)?.kind;
  return (
    (kind === 'invalid_argument' || kind === 'capability_unavailable') &&
    appVersion !== undefined &&
    client.identity !== undefined &&
    // shortcut: builds with the same CANOPY_VERSION (dev builds) still match; compare a build id once CANOPY_BUILD_ID is set and carried in the handshake
    client.identity.buildVersion !== appVersion
  );
}

/** A revision-3 answer holding a read that ended with no exit code. */
function hasUnfinishedRead(result: unknown): boolean {
  const reads: unknown = Reflect.get(Object(result), 'reads');
  return ['nameStatus', 'numstat', 'untracked', 'unmerged'].some((key) => {
    const read: unknown = Reflect.get(Object(reads), key);
    return (
      Reflect.get(Object(read), 'ok') === false &&
      Reflect.get(Object(read), 'exitCode') === null
    );
  });
}

export function createReachableDaemonGitRoute(
  options: ReachableDaemonGitRouteOptions,
): DaemonGitRoute {
  const { inputs, reachability, record, appVersion } = options;
  const attempts = new AsyncLocalStorage<Attempt>();
  // Cache revision refusals per operation until the daemon restarts.
  const skewedReads = new Set<string>();

  const watched: DaemonGitRouteInputs = {
    // Resolving a checkout and its hint is still admission. A Windows list
    // that needs interactive authentication can stay local before this point.
    repositoryPath: inputs.repositoryPath,
    hostContext: async () => {
      const attempt = attempts.getStore();
      if (attempt) {
        attempt.selected = true;
        if (reachability.isLatched()) {
          attempt.outage = 'latched';
          throw unavailable();
        }
      }
      try {
        return await inputs.hostContext();
      } catch (error) {
        if (attempt) attempt.outage ??= 'host_unavailable';
        throw error;
      }
    },
    connections: () => ({
      get: async (caller, owner) => {
        const attempt = attempts.getStore();
        let client: DaemonGitQueryClient;
        try {
          // A reconnecting session's getter throws while its lease is
          // replaced: as unreachable as a failed attach.
          ({ client } = await inputs.connections().get(caller, owner));
        } catch (error) {
          const reason =
            daemonUnreachableReason(error) ??
            (isLeaseRefusal(error) ? 'lease' : null);
          if (attempt && reason) attempt.outage ??= reason;
          throw error;
        }
        if (!attempt) return { client };
        attempt.client = client;
        return {
          client: {
            signal: client.signal,
            ...(client.manifest && { manifest: client.manifest }),
            ...(client.identity && { identity: client.identity }),
            query: async (name, params, queryOptions) => {
              const instance = VERSIONED_READS.has(name)
                ? instanceOf(client)
                : null;
              const key = instance === null ? null : `${instance}\0${name}`;
              if (key !== null && skewedReads.has(key)) {
                attempt.compatibility = 'version_skew';
                throw new Error(
                  'The daemon does not support this Git read revision.',
                );
              }
              try {
                const result = await client.query(name, params, queryOptions);
                if (
                  name === 'worker.git.diff.get' &&
                  hasUnfinishedRead(result)
                ) {
                  attempt.compatibility = 'read_timed_out';
                  throw new Error('The daemon did not finish the Git diff.');
                }
                attempt.result = true;
                return result;
              } catch (error) {
                if (client.signal.aborted) throw error;
                attempt.answered = true;
                if (isLeaseRefusal(error)) {
                  attempt.outage = 'lease';
                } else if (
                  key !== null &&
                  refusesThisRevision(client, error, appVersion)
                ) {
                  skewedReads.add(key);
                  attempt.compatibility = 'version_skew';
                } else if (name === 'worker.git.diff.get') {
                  if (
                    payloadOf(error)?.code === 'worker.git.diff.objectMissing'
                  )
                    attempt.compatibility = 'object_missing';
                  else if (overAnswerCap(error))
                    attempt.compatibility = 'too_large';
                }
                throw error;
              }
            },
          },
        };
      },
    }),
  };
  const route = options.createRoute(watched);

  const guarded = <T>(
    read: () => Promise<T>,
    compatibleRead?: () => Promise<T>,
  ): Promise<T> => {
    const attempt: Attempt = {
      selected: false,
      outage: null,
      client: null,
      answered: false,
      result: false,
      compatibility: null,
    };
    return attempts.run(attempt, async () => {
      try {
        const result = await read();
        if (attempt.result) record('served');
        return result;
      } catch (error) {
        if (!attempt.selected) throw error;
        if (attempt.outage === 'latched' || attempt.outage === 'lease') {
          record(attempt.outage === 'latched' ? 'latched' : 'refused');
          throw unavailable();
        }
        if (error instanceof BranchListRevisionMismatch) {
          record('version_skew');
          throw error;
        }
        // A setup timeout is tagged. A caller deadline or cancellation
        // must survive even if the session closes at the same time.
        const reason =
          attempt.outage ??
          (!attempt.result &&
          !attempt.answered &&
          !endedByCaller(error) &&
          attempt.client?.signal.aborted
            ? 'connection_lost'
            : null);
        if (reason) {
          reachability.noteFallback(reason);
          record(reason === 'host_unavailable' ? reason : 'unreachable');
          throw unavailable();
        }
        if (compatibleRead && attempt.compatibility && !endedByCaller(error)) {
          record(attempt.compatibility);
          return compatibleRead();
        }
        record('refused');
        throw error;
      }
    });
  };

  return {
    // CAN-9912 (Ruling 18:45): an admitted branch list never reads in
    // process; latch, W5 handoff, host or attach failure and an unanswered
    // connection loss refuse typed and retryable.
    branchList: (params, context, request, direct) =>
      guarded(() => route.branchList(params, context, request, direct)),
    worktreeHealth: (params, context, request, direct, settle) =>
      guarded(() =>
        route.worktreeHealth(params, context, request, direct, settle),
      ),
    changeSet: (params, repoPath, context, request, direct) => {
      const owner = request.owner ?? route.ownerFor(request.sender);
      // After a refusal the in-process read is bounded by navigation, not the
      // deadline, as the unrouted read is: a slow large repository still lists.
      const ended = AbortSignal.any([
        owner,
        ...(context.signal ? [context.signal] : []),
      ]);
      return guarded(
        () =>
          route.changeSet(
            params,
            repoPath,
            context,
            { ...request, owner },
            direct,
          ),
        () => untilAborted(direct(ended), ended, CHANGED_FILES),
      );
    },
    remoteGet<T>(
      params: WorkerGitRemoteGetParams,
      context: CanopyQueryOptions,
      request: DaemonGitRouteRequest,
      direct: () => Promise<T>,
    ): Promise<WorkerGitRemoteGetResult | T> {
      return guarded<WorkerGitRemoteGetResult | T>(() =>
        route.remoteGet(params, context, request, direct),
      );
    },
    mergeBase: (params, repoPath, context, request, direct) =>
      guarded(
        () => route.mergeBase(params, repoPath, context, request, direct),
        direct,
      ),
    branchPublication: (params, repoPath, context, request, direct) =>
      guarded(
        () =>
          route.branchPublication(params, repoPath, context, request, direct),
        direct,
      ),
    executable<T>(
      params: { readonly recheck: boolean },
      context: CanopyQueryOptions,
      request: DaemonGitRouteRequest,
      direct: () => Promise<T>,
    ): Promise<WorkerGitExecutableGetResult | T> {
      return guarded<WorkerGitExecutableGetResult | T>(
        () => route.executable(params, context, request, direct),
        direct,
      );
    },
    ownerFor: (sender) => route.ownerFor(sender),
    dispose: () => route.dispose(),
  };
}
