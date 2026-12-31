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

/*
 * `provider-usage:load` on core-daemon (CAN-9909), darwin, linux and win32.
 *
 * Interim host-fact snapshot (CR 805): main keeps the usage authority and
 * publishes the curated projection it already derived for Remote Control as
 * `worker.agent.providerUsage.snapshot.publish`; the daemon holds it and
 * answers `worker.agent.providerUsage.load`. Main publishes a new revision
 * when its facts differ from the held ones: before each load and, once the
 * first load has run, after each reconnect and whenever cached usage, a
 * native sign-in, the account proxy inventory, a durable account proxy
 * opt-in or routing commit (before the proxy reconciles it) or the AI
 * Credits routing choice changes. A native sign-in change invalidates the held revision at
 * once; a proxy or routing change invalidates it when the accounts the new
 * read lists differ. Any change fences in-flight loads until main has
 * checked its facts again, and a load that newer facts overtake is read
 * again. Every load names this run's
 * publisher id and newest revision, so the daemon refuses, typed, a missing,
 * invalidated or older snapshot rather than serve stale accounts. An outage
 * refuses typed too: nothing is answered in process. Refresh uses the same revision and account fences.
 */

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
/** Bounds each call, its session setup and owner handover included. */
const CALL_TIMEOUT_MS = 5_000;
/** Fact checks one load may wait for before it gives up. */
const MAX_LOAD_SYNCS = 4;
/** Bounds a load's wait for main's facts to reach the daemon. */
const SYNC_TIMEOUT_MS = 10_000;
/** Bounds the credential read a worker ticket allows. */
const READ_TIMEOUT_MS = 65_000;
/**
 * Bounds the checks and completions after a read. The worker's ticket
 * (95s) outlasts the read plus this window.
 */
const COMPLETE_TIMEOUT_MS = 20_000;
/** Main's own outage refusal; the daemon never answers it. */
const DAEMON_UNAVAILABLE_CODE = 'worker.agent.providerUsage.daemonUnavailable';

/** Main's own usage facts and their change signals; no provider I/O. */
export interface ProviderUsageSnapshotSource {
  /** The curated projection over cached usage and the passive proxy state. */
  read(signal?: AbortSignal): Promise<RemoteControlProviderUsageProjection>;
  /**
   * A credential-bound read, only upon a worker ticket. `scope` is the one
   * the refresh asked the worker for; a native read never joins a routed one.
   */
  readQuota?(
    provider: RefreshProvider,
    source: ReadSource,
    signal: AbortSignal,
    scope: RefreshScope,
  ): Promise<void>;
  /** Cached usage changed. */
  onChanged(listener: () => void): () => void;
  /**
   * A native provider sign-in changed (Codex `account/updated`), before any
   * usage of the new account is cached. Until it is, `read` withholds the
   * previous account's entry.
   */
  onSignInChanged(listener: () => void): () => void;
  /**
   * Whose accounts the projection lists may have changed: the account
   * proxy's connection or inventory, a committed proxy opt-in or routing
   * preference, or the AI Credits routing choice.
   */
  onAccountsChanged(listener: () => void): () => void;
  /** Includes generations that are retired without an inventory event. */
  routingRevision?(): string;
}

export interface ProviderUsageDaemonRoute {
  /** The projection the daemon holds for this run's newest revision. */
  load(): Promise<RemoteControlProviderUsageProjection>;
  /**
   * Remote Control's routed refresh, or the desktop Usage surface's native
   * one (`observability:refresh-usage`, CAN-9905). Both share the worker's
   * single-flight, epoch and revision fences.
   */
  refresh(
    provider: RefreshProvider,
    options?: { readonly scope?: RefreshScope },
  ): Promise<RemoteControlProviderUsageProjection>;
  /** Stops following changes; for tests and shutdown. */
  dispose(): void;
}

/** The retryable outage refusal every unreachable-daemon path answers. */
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

/** The route's sessions on main's shared lane, with owner handover. */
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
  // A refresh may join another's read until its 95s worker ticket expires.
  // Keep the 5s deadline for snapshots.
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

/** The daemon holds no current snapshot of this run (it may have restarted). */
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

/**
 * What a publish compares: the state without the overview's read time,
 * which main stamps on every read, so unchanged facts are not sent again.
 */
function fingerprintOf(state: WorkerAgentProviderUsageSnapshotState): string {
  return JSON.stringify(
    state.kind === 'present'
      ? { ...state, projection: { ...state.projection, updatedAt: '' } }
      : state,
  );
}

/**
 * Whose accounts a state lists: each entry's sign-in and the proxy's
 * accounts, without usage. An account change that keeps them republishes
 * without first invalidating the held revision.
 */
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

/** Settles with `pending`, or refuses typed once `ms` passes. */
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
  /** Each time the daemon lease is active again, as after a reconnect. */
  readonly onReconnect: (listener: () => void) => () => void;
  readonly publisherId?: string;
}): ProviderUsageDaemonRoute {
  const { source, sessions } = options;
  let epoch = 0;
  let accountLifetime = new AbortController();
  const publisherId = options.publisherId ?? randomUUID();
  /** The newest revision sent; loads accept nothing older. */
  let revision = 0;
  /** Advanced by every change; a fact check or load from before is fenced. */
  let generation = 0;
  let running = false;
  let pending = false;
  let waiters: LoadWaiter[] = [];
  /** A native sign-in change's invalidation, pending until the daemon takes it. */
  let invalidate = false;
  /** A proxy or routing change, pending until a read compares its accounts. */
  let recheck = false;
  /** The state last confirmed; an unchanged state is not sent again. */
  let held: string | undefined;
  /** Whose accounts the state last confirmed lists; kept across reconnects. */
  let heldAccounts: string | undefined;
  let stops: (() => void)[] | undefined;

  /** Check again at dispatch and acknowledgement, including lease changes. */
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

  /**
   * The projection as a snapshot state; never a partial or raw one. A read
   * that missed its deadline also carries that retryable refusal, so the
   * load answers it rather than the absent snapshot's `never`.
   */
  const readState = async (): Promise<{
    readonly state: WorkerAgentProviderUsageSnapshotState;
    readonly timedOut?: CanopyOperationError;
  }> => {
    const controller = new AbortController();
    try {
      const readPromise = source.read(controller.signal);
      // Avoid unhandled rejections if `readPromise` settles after expiry.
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
    // Only accounts that differ revoke the held revision; an unchanged
    // inventory refresh leaves it, and its loads, alone.
    if (
      recheck &&
      accountsOf(state) !== heldAccounts &&
      !(await publish({ kind: 'absent', reason: 'invalidated' }, observed))
    )
      return undefined;
    if (!(await publish(state, observed)) || observed !== generation)
      return undefined;
    // The daemon now holds nothing current; the caller may retry the read.
    if (timedOut) throw timedOut;
    recheck = false;
    return {
      generation: observed,
      revision,
      updatedAt:
        state.kind === 'present' ? state.projection.updatedAt : undefined,
    };
  };

  // Detach this read's callers before the first await. Later loads and
  // changes share the next read, even if this one fails. With no new work
  // a failed attempt stops here instead of spinning on an offline daemon.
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
        // A change overtook this attempt: its failure is not the current
        // facts' answer. Its loads check again within their bound.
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
    // A restarted daemon holds nothing, so the same state is sent again.
    if (cause === 'reconnect') held = undefined;
    request();
  };

  const follow = (): void => {
    stops ??= [
      source.onChanged(() => changed('usage')),
      source.onSignInChanged(() => changed('signIn')),
      source.onAccountsChanged(() => changed('accounts')),
      options.onReconnect(() => changed('reconnect')),
    ];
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
    // A routed refresh keeps the wire it had before scopes (CAN-9909).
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

  /**
   * Begins a refresh against freshly checked facts. Undefined when a change
   * or retirement overtook it; the caller starts another attempt.
   */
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
      // A newer revision overtook the request: its refusal answers older facts.
      if (retired() || snapshot.generation !== generation) return undefined;
      throw unavailable(error);
    }
  };

  /**
   * Completes a read the worker ticketed. Another provider's usage can
   * publish a newer revision at any point; the ticket stays live, so this
   * checks the facts again and completes against the newer revision, within
   * `MAX_LOAD_SYNCS` checks and `COMPLETE_TIMEOUT_MS`. Undefined on
   * retirement; an exhausted bound discharges the ticket and refuses typed.
   */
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
        // Only a newer revision may retry; any other refusal is final.
        if (snapshot.generation === generation) break;
      }
    }
    // A failure consumes the ticket at any held revision at or above `begun`.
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
        const routing = source.routingRevision?.();
        const retired = (): boolean => {
          if (!signal.aborted && routing !== source.routingRevision?.())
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
            if (!source.readQuota) throw unavailable();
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
        // The desktop's native refresh is answered once its own read is done;
        // it reads usage from main's overview, never from this projection, so
        // a newer revision of other providers' usage does not refuse it.
        if (scope === 'native')
          return {
            ...result.projection,
            updatedAt: snapshot.updatedAt ?? result.projection.updatedAt,
          };
        // A usage event during the reply can change other providers too.
        // The load keeps its own typed refusals.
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
      /** A newer revision a recheck verified, queried next without another. */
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
          // A change overtook the query: its failure answers older facts.
          if (snapshot.generation !== generation) continue;
          // The daemon restarted inside this load's own session and holds
          // nothing of this run yet: send the facts again, once.
          if (!resent && isSnapshotRefusal(error)) {
            resent = true;
            held = undefined;
            continue;
          }
          throw typed(error);
        }
        // A change during the query: answer only once main has checked its
        // facts again and they still match the revision read.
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
        // Remote Control orders loads against refreshes by read time. An
        // unchanged revision still has a fresh observation from this batch.
        return {
          ...result.projection,
          updatedAt: snapshot.updatedAt ?? result.projection.updatedAt,
        };
      }
    },
    dispose(): void {
      accountLifetime.abort();
      for (const stop of stops?.splice(0) ?? []) stop();
    },
  };
}

/** Whether this platform reads provider usage through the daemon. */
export function selectDaemonProviderUsage(): boolean {
  const platform = resolveReadRoutePlatform();
  return (
    platform !== null && DAEMON_PROVIDER_USAGE_PLATFORMS[platform] === true
  );
}
