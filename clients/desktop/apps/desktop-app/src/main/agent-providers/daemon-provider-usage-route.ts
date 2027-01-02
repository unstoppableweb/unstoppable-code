import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
} from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_AGENT_PROVIDER_USAGE_CODES,
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  WorkerAgentProviderUsageProjectionSchema,
  WorkerAgentProviderUsageRefreshResultSchema,
  type WorkerAgentProviderUsageRefreshParams,
  type WorkerAgentProviderUsageRefreshResult,
  type WorkerAgentProviderUsageSnapshotState,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlProviderUsageProjection } from '@canopy/protocol/remote-control/shell';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const DAEMON_PROVIDER_USAGE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

type RefreshProvider = WorkerAgentProviderUsageRefreshParams['provider'];
type RefreshScope = NonNullable<WorkerAgentProviderUsageRefreshParams['scope']>;
type ReadSource = Extract<
  WorkerAgentProviderUsageRefreshResult,
  { kind: 'read' }
>['source'];
const REFRESH = 'worker.agent.providerUsage.refresh';
const LOAD = 'worker.agent.providerUsage.load' as const;
const PUBLISH = 'worker.agent.providerUsage.snapshot.publish' as const;
const CALL_TIMEOUT_MS = 5_000;
const MAX_LOAD_SYNCS = 4;
const SYNC_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 65_000;
const COMPLETE_TIMEOUT_MS = 20_000;
const DAEMON_UNAVAILABLE_CODE = 'worker.agent.providerUsage.daemonUnavailable';

export interface ProviderUsageSnapshotSource {
  read(signal: AbortSignal): Promise<RemoteControlProviderUsageProjection>;
  readQuota(
    provider: RefreshProvider,
    source: ReadSource,
    signal: AbortSignal,
    scope: RefreshScope,
  ): Promise<void>;
  onChanged(listener: () => void): void;
  onSignInChanged(listener: () => void): void;
  onAccountsChanged(listener: () => void): void;
  routingRevision(): string;
}

export interface ProviderUsageDaemonRoute {
  load(): Promise<RemoteControlProviderUsageProjection>;
  refresh(
    provider: RefreshProvider,
    options?: { readonly scope?: RefreshScope },
  ): Promise<RemoteControlProviderUsageProjection>;
}

export function createProviderUsageUnavailableError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: DAEMON_UNAVAILABLE_CODE,
      message:
        "Provider usage isn't available while the background service is unreachable.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

const unavailable = createProviderUsageUnavailableError;

export function createProviderUsageRouteSessions(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): Pick<ElectronDaemonRouteSessions<ElectronDaemonClient>, 'run'> {
  const create = (
    timeout: number,
  ): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
    createElectronDaemonRouteSessions<ElectronDaemonClient>({
      rpcTimeoutMs: timeout,
      ...host,
      operations: [LOAD, PUBLISH, REFRESH],
      clientInstanceId: 'electron-main:provider-usage',
      grants: [WORKER_AGENT_PROVIDER_USAGE_GRANT],
      unavailable,
      notOffered: () =>
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message: "The background service doesn't serve provider usage.",
          retry: { kind: 'never' },
        }),
    });
  const snapshots = create(CALL_TIMEOUT_MS);
  const refresh = create(100_000);
  return {
    run: (op, call) => (op === REFRESH ? refresh : snapshots).run(op, call),
  };
}

function typed(error: unknown): unknown {
  if (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'failed_precondition' &&
    error.payload.code === undefined &&
    error.payload.message === DAEMON_LEASE_FENCED_MESSAGES.moved
  )
    return unavailable(error);
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function isSnapshotRefusal(error: unknown): boolean {
  const code =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload.code
      : undefined;
  return (
    code === WORKER_AGENT_PROVIDER_USAGE_CODES.unavailable ||
    code === WORKER_AGENT_PROVIDER_USAGE_CODES.stale
  );
}

function fingerprintOf(state: WorkerAgentProviderUsageSnapshotState): string {
  return JSON.stringify(
    state.kind === 'present'
      ? { ...state, projection: { ...state.projection, updatedAt: '' } }
      : state,
  );
}

function accountsOf(state: WorkerAgentProviderUsageSnapshotState): string {
  if (state.kind !== 'present') return state.kind;
  return JSON.stringify(
    state.projection.providers.map((entry) => [
      entry.provider,
      entry.authState,
      entry.accountEmail ?? null,
      entry.accountLabel ?? null,
      entry.planLabel ?? null,
      entry.accounts?.map((account) => [
        account.id,
        account.label ?? null,
        account.planLabel ?? null,
      ]) ?? null,
    ]),
  );
}

function within<T>(
  pending: Promise<T>,
  ms: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(unavailable());
    }, ms);
    timer.unref?.();
  });
  return Promise.race([pending, expired]).finally(() => clearTimeout(timer));
}

interface VerifiedSnapshot {
  readonly generation: number;
  readonly revision: number;
  readonly updatedAt: string | undefined;
}

interface LoadWaiter {
  resolve(snapshot: VerifiedSnapshot | undefined): void;
  reject(error: unknown): void;
}

export function createProviderUsageDaemonRoute(options: {
  readonly source: ProviderUsageSnapshotSource;
  readonly sessions: Pick<
    ElectronDaemonRouteSessions<ElectronDaemonClient>,
    'run'
  >;
  readonly onReconnect: (listener: () => void) => void;
}): ProviderUsageDaemonRoute {
  const { source, sessions } = options;
  let epoch = 0;
  let accountLifetime = new AbortController();
  const publisherId = randomUUID();
  let revision = 0;
  let generation = 0;
  let running = false;
  let pending = false;
  let waiters: LoadWaiter[] = [];
  let invalidate = false;
  let recheck = false;
  let held: string | undefined;
  let heldAccounts: string | undefined;
  let following = false;

  const publish = async (
    state: WorkerAgentProviderUsageSnapshotState,
    observed: number,
  ): Promise<boolean> => {
    if (observed !== generation) return false;
    const fingerprint = fingerprintOf(state);
    if (fingerprint === held) return true;
    held = undefined;
    revision += 1;
    const params = { publisherId, revision, state };
    await sessions
      .run(PUBLISH, (client, callOptions) => {
        if (observed !== generation) {
          return Promise.resolve(undefined);
        }
        return client.instruction(PUBLISH, params, callOptions);
      })
      .catch((error: unknown) => {
        throw typed(error);
      });
    if (observed !== generation) return false;
    held = fingerprint;
    heldAccounts = accountsOf(state);
    return true;
  };

  const readState = async (): Promise<{
    readonly state: WorkerAgentProviderUsageSnapshotState;
    readonly timedOut?: CanopyOperationError;
  }> => {
    const controller = new AbortController();
    try {
      const readPromise = source.read(controller.signal);
      void readPromise.catch(() => undefined);
      const parsed = WorkerAgentProviderUsageProjectionSchema.safeParse(
        await within(readPromise, CALL_TIMEOUT_MS, () => controller.abort()),
      );
      if (parsed.success)
        return { state: { kind: 'present', projection: parsed.data } };
      logMainProcessWarn('Provider usage snapshot failed its contract', {
        issues: parsed.error.issues.length,
      });
    } catch (error) {
      logMainProcessWarn('Provider usage snapshot could not be read');
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === DAEMON_UNAVAILABLE_CODE
      )
        return {
          state: { kind: 'absent', reason: 'unavailable' },
          timedOut: error,
        };
    }
    return { state: { kind: 'absent', reason: 'unavailable' } };
  };

  const sync = async (): Promise<VerifiedSnapshot | undefined> => {
    const observed = generation;
    if (invalidate) {
      if (
        !(await publish({ kind: 'absent', reason: 'invalidated' }, observed)) ||
        observed !== generation
      )
        return undefined;
      invalidate = false;
    }
    const { state, timedOut } = await readState();
    if (observed !== generation) return undefined;
    if (
      recheck &&
      accountsOf(state) !== heldAccounts &&
      !(await publish({ kind: 'absent', reason: 'invalidated' }, observed))
    )
      return undefined;
    if (!(await publish(state, observed)) || observed !== generation)
      return undefined;
    if (timedOut) throw timedOut;
    recheck = false;
    return {
      generation: observed,
      revision,
      updatedAt:
        state.kind === 'present' ? state.projection.updatedAt : undefined,
    };
  };

  const drain = async (): Promise<void> => {
    running = true;
    while (pending) {
      pending = false;
      const batch = waiters;
      waiters = [];
      const observed = generation;
      try {
        const snapshot = await sync();
        for (const waiter of batch) waiter.resolve(snapshot);
      } catch (error) {
        if (observed !== generation) {
          for (const waiter of batch) waiter.resolve(undefined);
          continue;
        }
        for (const waiter of batch) waiter.reject(error);
        if (!batch.length)
          logMainProcessWarn('Provider usage snapshot publish failed');
      }
    }
    running = false;
  };

  const request = (waiter?: LoadWaiter): void => {
    if (waiter) waiters.push(waiter);
    pending = true;
    if (!running) void drain();
  };

  const changed = (
    cause: 'usage' | 'signIn' | 'accounts' | 'reconnect',
  ): void => {
    generation += 1;
    if (cause !== 'usage') {
      epoch += 1;
      accountLifetime.abort();
      accountLifetime = new AbortController();
    }
    if (cause === 'signIn') invalidate = true;
    if (cause === 'accounts') recheck = true;
    if (cause === 'reconnect') held = undefined;
    request();
  };

  const follow = (): void => {
    if (following) return;
    source.onChanged(() => changed('usage'));
    source.onSignInChanged(() => changed('signIn'));
    source.onAccountsChanged(() => changed('accounts'));
    options.onReconnect(() => changed('reconnect'));
    following = true;
  };

  const refreshed = (): Promise<VerifiedSnapshot | undefined> =>
    new Promise((resolve, reject) => request({ resolve, reject }));

  const advance = async (
    provider: RefreshProvider,
    scope: RefreshScope,
    observed: number,
    verifiedRevision: number,
    action: WorkerAgentProviderUsageRefreshParams['action'],
  ): Promise<WorkerAgentProviderUsageRefreshResult> => {
    const params = {
      publisherId,
      provider,
      ...(scope === 'native' ? { scope } : {}),
      epoch: observed,
      revision: verifiedRevision,
      action,
    };
    const reply = await sessions.run(REFRESH, (client, callOptions) =>
      client.instruction(REFRESH, params, callOptions),
    );
    const parsed = WorkerAgentProviderUsageRefreshResultSchema.safeParse(reply);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  };

  const begin = async (
    provider: RefreshProvider,
    scope: RefreshScope,
    observed: number,
    retired: () => boolean,
  ): Promise<
    | {
        readonly snapshot: VerifiedSnapshot;
        readonly result: WorkerAgentProviderUsageRefreshResult;
      }
    | undefined
  > => {
    const snapshot = await within(refreshed(), SYNC_TIMEOUT_MS);
    if (!snapshot || snapshot.generation !== generation || retired())
      return undefined;
    try {
      const result = await advance(
        provider,
        scope,
        observed,
        snapshot.revision,
        { kind: 'begin' },
      );
      return retired() ? undefined : { snapshot, result };
    } catch (error) {
      if (retired() || snapshot.generation !== generation) return undefined;
      throw unavailable(error);
    }
  };

  const complete = async (
    provider: RefreshProvider,
    scope: RefreshScope,
    observed: number,
    ticket: string,
    begun: number,
    retired: () => boolean,
  ): Promise<
    | {
        readonly snapshot: VerifiedSnapshot;
        readonly result: WorkerAgentProviderUsageRefreshResult;
      }
    | undefined
  > => {
    const deadline = Date.now() + COMPLETE_TIMEOUT_MS;
    let cause: unknown;
    for (let syncs = 0; syncs < MAX_LOAD_SYNCS; syncs += 1) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      let snapshot: VerifiedSnapshot | undefined;
      try {
        snapshot = await within(refreshed(), left);
      } catch (error) {
        if (retired()) return undefined;
        cause = error;
        break;
      }
      if (retired()) return undefined;
      if (!snapshot || snapshot.generation !== generation) continue;
      try {
        const result = await within(
          advance(provider, scope, observed, snapshot.revision, {
            kind: 'complete',
            ticket,
          }),
          Math.max(deadline - Date.now(), 0),
        );
        return retired() ? undefined : { snapshot, result };
      } catch (error) {
        if (retired()) return undefined;
        cause = error;
        if (snapshot.generation === generation) break;
      }
    }
    await advance(provider, scope, observed, begun, {
      kind: 'failed',
      ticket,
    }).catch(() => undefined);
    throw unavailable(cause);
  };

  return {
    async refresh(
      provider,
      options,
    ): Promise<RemoteControlProviderUsageProjection> {
      const scope = options?.scope ?? 'routed';
      follow();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const observed = epoch;
        const signal = accountLifetime.signal;
        const routing = source.routingRevision();
        const retired = (): boolean => {
          if (!signal.aborted && routing !== source.routingRevision())
            changed('accounts');
          return signal.aborted;
        };
        let begun: Awaited<ReturnType<typeof begin>>;
        try {
          begun = await begin(provider, scope, observed, retired);
        } catch (error) {
          if (retired()) continue;
          throw error;
        }
        if (!begun) continue;
        let { snapshot, result } = begun;
        if (result.kind === 'read') {
          const { ticket, source: port } = result;
          try {
            const timeout = new AbortController();
            await within(
              source.readQuota(
                provider,
                port,
                AbortSignal.any([signal, timeout.signal]),
                scope,
              ),
              READ_TIMEOUT_MS,
              () => timeout.abort(),
            );
          } catch (error) {
            if (retired()) continue;
            await advance(provider, scope, observed, snapshot.revision, {
              kind: 'failed',
              ticket,
            }).catch(() => undefined);
            throw unavailable(error);
          }
          if (retired()) continue;
          let completed: Awaited<ReturnType<typeof complete>>;
          try {
            completed = await complete(
              provider,
              scope,
              observed,
              ticket,
              snapshot.revision,
              retired,
            );
          } catch (error) {
            if (retired()) continue;
            throw error;
          }
          if (!completed) continue;
          ({ snapshot, result } = completed);
        }
        if (result.kind !== 'done') throw unavailable();
        if (scope === 'native')
          return {
            ...result.projection,
            updatedAt: snapshot.updatedAt ?? result.projection.updatedAt,
          };
        if (snapshot.generation !== generation || result.revision < revision)
          return this.load();
        if (result.revision !== revision) throw unavailable();
        return {
          ...result.projection,
          updatedAt: snapshot.updatedAt ?? result.projection.updatedAt,
        };
      }
      throw unavailable();
    },
    async load(): Promise<RemoteControlProviderUsageProjection> {
      follow();
      let syncs = 0;
      let resent = false;
      const verified = (): Promise<VerifiedSnapshot | undefined> => {
        if (syncs >= MAX_LOAD_SYNCS) return Promise.reject(unavailable());
        syncs += 1;
        return within(refreshed(), SYNC_TIMEOUT_MS);
      };
      let carried: VerifiedSnapshot | undefined;
      read: for (;;) {
        let snapshot = carried ?? (await verified());
        carried = undefined;
        if (
          !snapshot ||
          snapshot.generation !== generation ||
          snapshot.revision !== revision
        )
          continue;
        const params = { publisherId, minRevision: snapshot.revision };
        let result: {
          readonly projection: RemoteControlProviderUsageProjection;
        };
        try {
          result = await sessions.run(LOAD, (client, callOptions) =>
            client.query(LOAD, params, callOptions),
          );
        } catch (error) {
          if (snapshot.generation !== generation) continue;
          if (!resent && isSnapshotRefusal(error)) {
            resent = true;
            held = undefined;
            continue;
          }
          throw typed(error);
        }
        while (snapshot.generation !== generation) {
          const next = await verified();
          if (!next) continue read;
          if (next.revision !== snapshot.revision) {
            carried = next;
            continue read;
          }
          snapshot = next;
        }
        if (snapshot.revision !== revision) continue;
        return {
          ...result.projection,
          updatedAt: snapshot.updatedAt ?? result.projection.updatedAt,
        };
      }
    },
  };
}

export function selectDaemonProviderUsage(): boolean {
  const platform = resolveReadRoutePlatform();
  return (
    platform !== null && DAEMON_PROVIDER_USAGE_PLATFORMS[platform] === true
  );
}
