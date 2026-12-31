import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
} from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
  WorkerAgentUsageLimitsPublishedSnapshotSchema,
  type WorkerAgentUsageLimitsSnapshotState,
} from '@canopy/protocol/canopy-core';
import {
  USAGE_LIMITS_MAX_ACCOUNTS,
  type UsageLimitsSnapshot,
} from '@canopy/protocol/provider-usage';
import { onAccountProxyInventoryChanged } from '../account-proxy/service';
import { onAccountProxyPreferencesCommitted } from '../account-proxy/preference-commits';
import { subscribeAiCreditsRoutingModeChanges } from '../agents/ai-credits-routing';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { peekObservabilityService } from '../observability';
import { createDesktopUsageLimitsHost } from './desktop-usage-limits-host';

/*
 * `provider-usage:limits-get` (`worker.agent.usageLimits.get`) on core-daemon
 * (CAN-9909), darwin, linux and win32.
 *
 * Interim host-fact snapshot (CR 805): main keeps the passive usage-limits
 * authority (peeking already-created observability caches and passive account
 * proxy inventory; never starting services or refreshing providers) and
 * publishes the sanitized `UsageLimitsSnapshot` as
 * `worker.agent.usageLimits.snapshot.publish`; the daemon holds it in memory
 * and answers `worker.agent.usageLimits.get`. Main republishes before a read
 * only when its passive facts changed, and after each reconnect, usage event,
 * Codex account change, proxy inventory change, proxy preference commit, or AI
 * Credits routing change. Native sign-in changes invalidate the held revision
 * at once; proxy/routing changes invalidate it when the listed accounts
 * differ. An outage refuses typed with no in-process fallback.
 */

export const DAEMON_USAGE_LIMITS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const GET = 'worker.agent.usageLimits.get' as const;
const PUBLISH = 'worker.agent.usageLimits.snapshot.publish' as const;
/** Bounds each call, its session setup and owner handover included. */
const CALL_TIMEOUT_MS = 5_000;
/** Fact checks one read may wait for before it gives up. */
const MAX_LOAD_SYNCS = 4;
/** Bounds a read's wait for main's facts to reach the daemon. */
const SYNC_TIMEOUT_MS = 10_000;

/** Main's passive usage-limits facts and change signals; no provider I/O. */
export interface UsageLimitsSnapshotSource {
  /** Strictly passive read over already-created caches. */
  read(): UsageLimitsSnapshot | null | Promise<UsageLimitsSnapshot | null>;
  /**
   * Attaches any passive listeners not yet subscribed (for example once the
   * observability service is created). Returns newly created cleanup handles.
   */
  attachObservers?(callbacks: {
    readonly onUsageChanged: () => void;
    readonly onSignInChanged: () => void;
  }): readonly (() => void)[];
  /** Passive account-proxy inventory/preference or AI Credits routing change. */
  onAccountsChanged(listener: () => void): () => void;
}

export interface UsageLimitsDaemonRoute {
  /** The passive usage-limits snapshot the daemon holds for this run. */
  get(): Promise<UsageLimitsSnapshot>;
  /** Stops following changes; for tests and shutdown. */
  dispose(): void;
}

/** The retryable outage refusal every unreachable-daemon path answers. */
export function createUsageLimitsUnavailableError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "Provider usage limits aren't available while the background service is unreachable.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

const unavailable = createUsageLimitsUnavailableError;

/** The route's sessions on main's shared lane, with owner handover. */
export function createUsageLimitsRouteSessions(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): Pick<ElectronDaemonRouteSessions<ElectronDaemonClient>, 'run'> {
  return createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: CALL_TIMEOUT_MS,
    ...host,
    operations: [GET, PUBLISH],
    clientInstanceId: 'electron-main:usage-limits',
    grants: [
      WORKER_AGENT_GRANTS.usageRead,
      WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
    ],
    unavailable,
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: "The background service doesn't serve provider usage limits.",
        retry: { kind: 'never' },
      }),
  });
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

/** Matches `worker-agent-usage-limits.ts`'s vetted-observation requirement. */
function hasObservedUsageSource(snapshot: UsageLimitsSnapshot): boolean {
  return (
    snapshot.accounts.length > 0 ||
    snapshot.sources.some(
      (source) =>
        source.state === 'observed' ||
        (source.state === 'unavailable' && source.observedAt !== null),
    )
  );
}

/** Whether `worker.agent.usageLimits.get` reported an absent snapshot. */
function isAbsentSnapshotError(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'unavailable' &&
    error.payload.code === undefined &&
    error.payload.retry.kind === 'never'
  );
}

/**
 * What a publish compares: the state without `snapshotAt`, which main stamps
 * on every read, so unchanged passive facts are not sent again.
 */
function fingerprintOf(state: WorkerAgentUsageLimitsSnapshotState): string {
  return JSON.stringify(
    state.kind === 'present'
      ? { ...state, snapshot: { ...state.snapshot, snapshotAt: '' } }
      : state,
  );
}

/**
 * Whose accounts a snapshot lists, without quota numbers. An inventory or
 * routing change that preserves the account set republishes without first
 * invalidating the held revision.
 */
function accountsOf(state: WorkerAgentUsageLimitsSnapshotState): string {
  if (state.kind !== 'present') return state.kind;
  return JSON.stringify(
    state.snapshot.accounts.map((account) => [
      account.provider,
      account.source,
      account.authState,
      account.label ?? null,
      account.planLabel ?? null,
      account.status ?? null,
    ]),
  );
}

/** Settles with `pending`, or refuses typed once `ms` passes. */
function within<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(unavailable()), ms);
    timer.unref?.();
  });
  return Promise.race([pending, expired]).finally(() => clearTimeout(timer));
}

interface VerifiedSnapshot {
  readonly generation: number;
  readonly revision: number;
  readonly present: boolean;
  readonly snapshotAt: string | undefined;
}

interface ReadWaiter {
  resolve(snapshot: VerifiedSnapshot | undefined): void;
  reject(error: unknown): void;
}

export function createUsageLimitsDaemonRoute(options: {
  readonly source: UsageLimitsSnapshotSource;
  readonly sessions: Pick<
    ElectronDaemonRouteSessions<ElectronDaemonClient>,
    'run'
  >;
  /** Each time the daemon lease is active again, as after a reconnect. */
  readonly onReconnect: (listener: () => void) => () => void;
  readonly publisherId?: string;
}): UsageLimitsDaemonRoute {
  const { source, sessions } = options;
  const publisherId = options.publisherId ?? randomUUID();
  /** The newest revision sent. */
  let revision = 0;
  /** Advanced by every change; a fact check or read from before is fenced. */
  let generation = 0;
  let running = false;
  let pending = false;
  let waiters: ReadWaiter[] = [];
  /** A native sign-in change's invalidation, pending until the daemon takes it. */
  let invalidate = false;
  /** A proxy or routing change, pending until a read compares its accounts. */
  let recheck = false;
  /** The state last confirmed; an unchanged state is not sent again. */
  let held: string | undefined;
  /** Whose accounts the state last confirmed lists; kept across reconnects. */
  let heldAccounts: string | undefined;
  let stops: (() => void)[] | undefined;

  const publish = async (
    state: WorkerAgentUsageLimitsSnapshotState,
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
    readonly state: WorkerAgentUsageLimitsSnapshotState;
    readonly error?: CanopyOperationError;
  }> => {
    try {
      const raw = await within(Promise.resolve(source.read()), CALL_TIMEOUT_MS);
      if (raw === null)
        return { state: { kind: 'absent', reason: 'unavailable' } };
      if (raw.accounts.length > USAGE_LIMITS_MAX_ACCOUNTS) {
        return {
          state: { kind: 'absent', reason: 'unavailable' },
          error: new CanopyOperationError({
            kind: 'resource_exhausted',
            message:
              'The provider account inventory exceeds the snapshot limit.',
            retry: { kind: 'never' },
          }),
        };
      }
      const parsed =
        WorkerAgentUsageLimitsPublishedSnapshotSchema.safeParse(raw);
      if (parsed.success) {
        if (!hasObservedUsageSource(parsed.data)) {
          return { state: { kind: 'absent', reason: 'unavailable' } };
        }
        return { state: { kind: 'present', snapshot: parsed.data } };
      }
      logMainProcessWarn('Usage limits snapshot failed its contract', {
        issues: parsed.error.issues.length,
      });
    } catch (error) {
      logMainProcessWarn('Usage limits snapshot could not be read', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      if (error instanceof CanopyOperationError) {
        return {
          state: { kind: 'absent', reason: 'unavailable' },
          error,
        };
      }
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
    const { state, error } = await readState();
    if (observed !== generation) return undefined;
    if (
      recheck &&
      accountsOf(state) !== heldAccounts &&
      !(await publish({ kind: 'absent', reason: 'invalidated' }, observed))
    )
      return undefined;
    if (!(await publish(state, observed)) || observed !== generation)
      return undefined;
    if (error) throw error;
    recheck = false;
    return {
      generation: observed,
      revision,
      present: state.kind === 'present',
      snapshotAt:
        state.kind === 'present' ? state.snapshot.snapshotAt : undefined,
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
          logMainProcessWarn('Usage limits snapshot publish failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
      }
    }
    running = false;
  };

  const request = (waiter?: ReadWaiter): void => {
    if (waiter) waiters.push(waiter);
    pending = true;
    if (!running) void drain();
  };

  const changed = (
    cause: 'usage' | 'signIn' | 'accounts' | 'reconnect',
  ): void => {
    generation += 1;
    if (cause === 'signIn') invalidate = true;
    if (cause === 'accounts') recheck = true;
    if (cause === 'reconnect') held = undefined;
    request();
  };

  const follow = (): void => {
    if (!stops) {
      stops = [
        source.onAccountsChanged(() => changed('accounts')),
        options.onReconnect(() => changed('reconnect')),
      ];
    }
    const extra = source.attachObservers?.({
      onUsageChanged: () => changed('usage'),
      onSignInChanged: () => changed('signIn'),
    });
    if (extra && extra.length > 0) stops.push(...extra);
  };

  const refreshed = (): Promise<VerifiedSnapshot | undefined> =>
    new Promise((resolve, reject) => request({ resolve, reject }));

  return {
    async get(): Promise<UsageLimitsSnapshot> {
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
        let result: UsageLimitsSnapshot;
        try {
          result = await sessions.run(GET, (client, callOptions) =>
            client.query(GET, { scope: {} }, callOptions),
          );
        } catch (error) {
          if (snapshot.generation !== generation) continue;
          // The daemon restarted inside this read's own session and lost the
          // in-memory snapshot we had just confirmed: republish once.
          if (!resent && snapshot.present && isAbsentSnapshotError(error)) {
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
          ...result,
          snapshotAt: snapshot.snapshotAt ?? result.snapshotAt,
        };
      }
    },
    dispose(): void {
      for (const stop of stops?.splice(0) ?? []) stop();
    },
  };
}

/** Whether this platform reads passive usage limits through core-daemon. */
export function selectDaemonUsageLimits(): boolean {
  const platform = resolveReadRoutePlatform();
  return platform !== null && DAEMON_USAGE_LIMITS_PLATFORMS[platform] === true;
}

function onPassiveAccountSourcesChanged(listener: () => void): () => void {
  const stopInventory = onAccountProxyInventoryChanged(listener);
  const stopRouting = subscribeAiCreditsRoutingModeChanges(listener);
  const stopPreferences = onAccountProxyPreferencesCommitted(listener);
  return (): void => {
    stopInventory();
    stopRouting();
    stopPreferences();
  };
}

let daemonRoute: UsageLimitsDaemonRoute | null = null;

/**
 * `provider-usage:limits-get` through core-daemon (CAN-9909): main publishes
 * the passive snapshot {@link createDesktopUsageLimitsHost} derives without
 * starting services or refreshing providers, and core-daemon answers it.
 */
export function getUsageLimitsDaemonRoute(): UsageLimitsDaemonRoute {
  if (daemonRoute) return daemonRoute;
  const host = createDesktopUsageLimitsHost();
  let attachedObservability: ReturnType<typeof peekObservabilityService> = null;
  daemonRoute = createUsageLimitsDaemonRoute({
    source: {
      read: () =>
        host.get({
          caller: {
            principalId: 'core',
            clientInstanceId: 'electron-main:usage-limits',
            authorityId: host.authorityId,
            interfaceKind: 'desktop',
            grants: [WORKER_AGENT_GRANTS.usageRead],
          },
          metadata: {},
          signal: new AbortController().signal,
          requestId: randomUUID(),
        }),
      attachObservers: ({ onUsageChanged, onSignInChanged }) => {
        const service = peekObservabilityService();
        if (!service || service === attachedObservability) return [];
        attachedObservability = service;
        const stopUsage = service.subscribe((event) => {
          if (event.type === 'usage') onUsageChanged();
        });
        const stopSignIn = service.onCodexAccountUpdated(onSignInChanged);
        return [
          (): void => {
            stopUsage();
            stopSignIn();
            if (attachedObservability === service) attachedObservability = null;
          },
        ];
      },
      onAccountsChanged: onPassiveAccountSourcesChanged,
    },
    sessions: createUsageLimitsRouteSessions({
      selected: selectDaemonUsageLimits,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () =>
          getElectronDaemonHealth().setConsumerEnabled(
            'observability_reads',
            true,
          ),
        noteFallback: (reason) =>
          getElectronDaemonHealth().noteFallback('observability_reads', reason),
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    }),
    onReconnect: onElectronDaemonLeaseActive,
  });
  return daemonRoute;
}
