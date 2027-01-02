import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  BranchListRevisionMismatch,
  branchListUnavailable,
  CHANGED_FILES,
  daemonGitUnavailable,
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
import { isReadLeaseLost } from './daemon-read-lease';
import { daemonUnreachableReason } from './electron-daemon-connection';
import type { DaemonRouteReason } from './daemon-route-telemetry';

export interface DaemonGitReachability {
  readonly isLatched: () => boolean;
  readonly noteFallback: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonGitRouteInputs {
  readonly hostContext: DaemonGitRouteOptions['hostContext'];
  readonly connections: DaemonGitRouteOptions['connections'];
  readonly repositoryPath: DaemonGitRouteOptions['repositoryPath'];
}

export interface ReachableDaemonGitRouteOptions {
  readonly inputs: DaemonGitRouteInputs;
  readonly reachability: DaemonGitReachability;
  readonly createRoute: (inputs: DaemonGitRouteInputs) => DaemonGitRoute;
  readonly record: (reason: DaemonRouteReason<'git_reads'>) => void;
  readonly appVersion: string | undefined;
}

interface Attempt {
  selected: boolean;
  outage: BackgroundServiceUnreachableReason | 'latched' | 'lease' | null;
  mayHaveWritten: boolean;
  client: { readonly signal: AbortSignal } | null;
  answered: boolean;
  result: boolean;
  compatibility:
    | 'version_skew'
    | 'object_missing'
    | 'read_timed_out'
    | 'too_large'
    | null;
}

const VERSIONED_READS: ReadonlySet<string> = new Set([
  'worker.git.diff.get',
  'worker.git.mergeBase.get',
  'worker.git.branch.publication.get',
  'worker.git.executable.get',
]);

function endedByCaller(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'cancelled' ||
      error.payload.kind === 'deadline_exceeded')
  );
}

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

function overAnswerCap(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'resource_exhausted' &&
    payload.retry.kind === 'after_refresh' &&
    payload.retry.resource === 'repository'
  );
}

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
    client.identity.buildVersion !== appVersion
  );
}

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
  const skewedReads = new Set<string>();

  const watched: DaemonGitRouteInputs = {
    repositoryPath: inputs.repositoryPath,
    hostContext: async () => {
      const attempt = attempts.getStore();
      if (attempt) {
        attempt.selected = true;
        if (reachability.isLatched()) {
          attempt.outage = 'latched';
          throw daemonGitUnavailable();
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
                if (isReadLeaseLost(error)) {
                  attempt.outage = 'lease';
                  attempt.mayHaveWritten =
                    name === 'worker.git.branch.list' && !isLeaseRefusal(error);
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
      mayHaveWritten: false,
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
          throw attempt.mayHaveWritten
            ? classifyError(
                branchListUnavailable(),
                'external.service_unavailable',
              )
            : daemonGitUnavailable();
        }
        if (error instanceof BranchListRevisionMismatch) {
          record('version_skew');
          throw error;
        }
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
          throw daemonGitUnavailable();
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
    branchList: (params, context, request, direct) =>
      guarded(() => route.branchList(params, context, request, direct)),
    worktreeHealth: (params, context, request, direct, settle) =>
      guarded(() =>
        route.worktreeHealth(params, context, request, direct, settle),
      ),
    changeSet: (params, repoPath, context, request, direct) => {
      const owner = request.owner ?? route.ownerFor(request.sender);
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
