import { randomUUID } from 'node:crypto';
import {
  canopyDaemonRefusal,
  canopyLaunchDetails,
  canopyPathSharedWithAnotherAccount,
} from '@canopy/core-client/node';
import {
  CanopyClientError,
  createCanopyAuthorityRegistry,
  createCanopyClientLease,
  toCanopyClientError,
  type CanopyAuthorityConnection,
  type CanopyClientLease,
  type CanopyLeaseClient,
} from '@canopy/core-client';
import { isCanopyInvalidResult } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CanopyCallerDescriptorSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type {
  BackgroundServiceLaunchFacts,
  BackgroundServiceUnreachableReason,
} from '@canopy/desktop-shared/lib/background-service-status';
import { electronMainClientLane } from './electron-daemon-client-ids';
import { createLeaseCallWatch } from './lease-call-watch';
import { noteSecurityPolicyBlock } from './security-policy-block';

type Connection = CanopyLeaseClient & CanopyAuthorityConnection;

export type ElectronDaemonReachability =
  | { readonly kind: 'reached' }
  | { readonly kind: 'lost' }
  | { readonly kind: 'abandoned' }
  | {
      readonly kind: 'unreachable';
      readonly reason: BackgroundServiceUnreachableReason;
      readonly mayPass?: true;
      readonly launch?: BackgroundServiceLaunchFacts;
    };

export interface ElectronDaemonSession<C extends Connection> {
  readonly signal: AbortSignal;
  readonly client: C;
  readonly lease: Pick<CanopyClientLease<C>, 'state' | 'lease' | 'register'>;
  close(): Promise<void>;
}

export type ElectronDaemonSessionState<C extends Connection> =
  | { readonly state: 'live'; readonly client: C }
  | { readonly state: 'recovering' | 'ended' };

export function readElectronDaemonSession<C extends Connection>(
  session: ElectronDaemonSession<C> | undefined,
): ElectronDaemonSessionState<C> {
  if (!session || session.signal.aborted) return { state: 'ended' };
  const { state } = session.lease;
  if (state === 'released' || state === 'failed') return { state: 'ended' };
  if (state !== 'active') return { state: 'recovering' };
  try {
    const { client } = session;
    return client.signal.aborted
      ? { state: 'recovering' }
      : { state: 'live', client };
  } catch {
    return { state: 'recovering' };
  }
}

export type ElectronDaemonHold =
  | 'none'
  | 'recovery'
  | 'restart_required'
  | 'stopped';

export interface ElectronDaemonAcquired<C extends Connection> {
  readonly session: ElectronDaemonSession<C>;
  readonly generation: number;
  readonly fail: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface ElectronDaemonConnectionService<C extends Connection> {
  get(
    caller: CanopyCallerDescriptor,
    owner: AbortSignal,
    options?: ElectronDaemonGetOptions<C>,
  ): Promise<ElectronDaemonSession<C>>;
  acquire(
    caller: CanopyCallerDescriptor,
    owner: AbortSignal,
  ): Promise<ElectronDaemonAcquired<C>>;
  idle?(session: object, owner: AbortSignal): Promise<boolean>;
  reconnect?(needed: (client: C, clientInstanceId: string) => boolean): void;
  dispose(): Promise<void>;
}

export type ElectronDaemonSetupPhase =
  | 'authority'
  | 'attach'
  | 'verify'
  | 'lease';

export type ElectronDaemonRefusalReason =
  | 'no_free_session'
  | 'held'
  | 'backoff'
  | 'client_not_accepted'
  | 'changed_while_connecting';

export interface ElectronDaemonRefusalNote {
  readonly reason: ElectronDaemonRefusalReason;
  readonly hold: ElectronDaemonHold;
  readonly onDemand: number;
  readonly onDemandLimit: number;
  readonly pinned: number;
  readonly shared: number;
}

export interface ElectronDaemonConnectionOptions<C extends Connection> {
  readonly enabled: boolean;
  readonly authorityId: string | ((signal: AbortSignal) => Promise<string>);
  readonly attach: (
    signal: AbortSignal,
    connected: (client?: C) => void,
    opened?: (connection: ElectronDaemonTransport) => void,
    beforeDial?: (signal: AbortSignal) => Promise<void>,
    spawned?: () => void,
  ) => Promise<C>;
  readonly setupTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly onSession?: (
    session: ElectronDaemonSession<C>,
    caller: CanopyCallerDescriptor,
  ) => void;
  readonly onReachability?: (event: ElectronDaemonReachability) => void;
  readonly onLeaseActive?: (client: C) => void;
  readonly onRefusal?: (note: ElectronDaemonRefusalNote) => void;
  readonly onSetupFailure?: (
    error: unknown,
    reason: BackgroundServiceUnreachableReason,
    timeoutPhase?: ElectronDaemonSetupPhase,
  ) => void;
  readonly isRestartRefusal?: (error: unknown) => boolean;
  readonly hold?: () => ElectronDaemonHold;
  readonly recovery?: AbortSignal;
  readonly retrySequence?: () => number;
  readonly lease?: {
    readonly label: string;
    readonly interactive: boolean;
    readonly foreground: boolean;
  };
}
export interface ElectronDaemonTransport {
  readonly transportClosed?: Promise<void>;
  readonly signal: AbortSignal;
}
export interface ElectronDaemonGetOptions<C extends Connection = Connection> {
  readonly acceptClient?: (client: C) => boolean;
  readonly reprobe?: boolean;
  readonly replacing?: readonly object[];
}
const failure = (
  kind: CanopyClientError['payload']['kind'],
  message: string,
): CanopyClientError =>
  new CanopyClientError({ kind, message, retry: { kind: 'never' } });

const ignore = (): void => undefined;
const unreachable = new WeakMap<object, BackgroundServiceUnreachableReason>();
const refusals = new WeakSet<object>();
const preForwardRefusals = new WeakSet<object>();
const busyRefusals = new WeakMap<object, object>();
const lossCauses = new WeakMap<object, CanopyClientError>();

export function electronDaemonRefusal(): CanopyClientError {
  const error = failure(
    'unavailable',
    'Desktop daemon is not accepting this call now.',
  );
  refusals.add(error);
  return error;
}

export function isElectronDaemonRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusals.has(error);
}

export function isElectronDaemonPreForwardRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preForwardRefusals.has(error)
  );
}

function markPreForwardRefusal(error: CanopyClientError): CanopyClientError {
  const copy = new CanopyClientError(error.payload);
  const reason = unreachable.get(error);
  if (reason !== undefined) unreachable.set(copy, reason);
  if (refusals.has(error)) refusals.add(copy);
  const busySession = busyRefusals.get(error);
  if (busySession !== undefined) busyRefusals.set(copy, busySession);
  preForwardRefusals.add(copy);
  return copy;
}

export const LATCHING_UNREACHABLE_REASONS: ReadonlySet<BackgroundServiceUnreachableReason> =
  new Set<BackgroundServiceUnreachableReason>([
    'start_failed',
    'endpoint_repair_required',
    'data_folder_shared',
    'security_policy_blocked',
    'data_folder_mismatch',
    'connect_timeout',
    'host_unavailable',
    'reconnect_failed',
  ]);

export const DIAGNOSED_UNREACHABLE_REASONS: ReadonlySet<BackgroundServiceUnreachableReason> =
  new Set<BackgroundServiceUnreachableReason>([
    'endpoint_repair_required',
    'data_folder_shared',
    'security_policy_blocked',
    'data_folder_mismatch',
  ]);

const PASSING_FAILURES: ReadonlySet<CanopyClientError['payload']['kind']> =
  new Set(['unavailable', 'internal', 'deadline_exceeded'] as const);

const attemptMayPass = (error: unknown): boolean =>
  canopyDaemonRefusal(error) === null &&
  PASSING_FAILURES.has(toCanopyClientError(error).payload.kind);

function serviceExitFacts(
  error: unknown,
): BackgroundServiceLaunchFacts | undefined {
  const refusal = canopyDaemonRefusal(error);
  if (
    refusal !== 'exited_before_ready' &&
    refusal !== 'endpoint_repair_required' &&
    refusal !== 'data_folder_mismatch'
  )
    return undefined;
  const { exitCode, signal } = canopyLaunchDetails(error);
  return {
    refusal,
    ...(exitCode !== undefined && { exitCode }),
    ...(signal && { signal }),
  };
}

export function daemonUnreachableReason(
  error: unknown,
): BackgroundServiceUnreachableReason | null {
  return typeof error === 'object' && error !== null
    ? (unreachable.get(error) ?? null)
    : null;
}

export function daemonLossCause(error: unknown): CanopyClientError | undefined {
  return typeof error === 'object' && error !== null
    ? lossCauses.get(error)
    : undefined;
}

export function isDaemonCloudAccountMismatch(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.kind === 'failed_precondition' &&
    (error.payload.code?.endsWith('.accountMismatch') ?? false)
  );
}

export function markUnreachable<E>(
  error: E,
  reason: BackgroundServiceUnreachableReason,
): E | CanopyClientError {
  const marked =
    typeof error === 'object' && error !== null
      ? error
      : failure('unavailable', 'Desktop daemon is unreachable.');
  if (!unreachable.has(marked)) unreachable.set(marked, reason);
  return marked;
}

function attachFailureReason(
  error: unknown,
): BackgroundServiceUnreachableReason | null {
  if (error instanceof CanopyClientError && error.payload.kind === 'cancelled')
    return null;
  const refusal = canopyDaemonRefusal(error);
  if (refusal === 'endpoint_repair_required') return 'endpoint_repair_required';
  if (refusal === 'data_folder_mismatch') return 'data_folder_mismatch';
  if (canopyPathSharedWithAnotherAccount(error)) return 'data_folder_shared';
  if (noteSecurityPolicyBlock(error)) return 'security_policy_blocked';
  if (!(error instanceof CanopyClientError)) return 'start_failed';
  return error.payload.kind === 'deadline_exceeded'
    ? 'connect_timeout'
    : 'start_failed';
}

const SESSIONS_PER_CLIENT = 4;

const OUTBOUND_CALLS: ReadonlySet<string | symbol> = new Set([
  'query',
  'instruction',
  'openStream',
  'send',
  'openChannel',
]);

const keyOf = (caller: CanopyCallerDescriptor): string =>
  `${caller.clientInstanceId}\0${stableStringify(caller)}`;

const keyFor = (
  caller: CanopyCallerDescriptor,
  lane?: ElectronMainSharedLane,
): string => (lane ? `${keyOf(caller)}\0${lane}` : keyOf(caller));

export const ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS = 32;

export const CLOUD_ACCOUNT_REGISTRATION = 'cloud-account';

const REFUSAL_NOTE_MS = 10_000;
const IDLE_SESSION_MS = 60_000;
const IDLE_SWEEP_MS = 15_000;

const SHARED_PRINCIPAL_ID = 'local-desktop-user';

const transportClosedOf = (source: object): Promise<void> | undefined => {
  const own: unknown = Reflect.get(source, 'transportClosed');
  if (own instanceof Promise) return own;
  const connection: unknown = Reflect.get(source, 'connection');
  if (typeof connection !== 'object' || connection === null) return undefined;
  const nested: unknown = Reflect.get(connection, 'transportClosed');
  return nested instanceof Promise ? nested : undefined;
};

const physicalClose = (source: {
  readonly signal: AbortSignal;
}): Promise<void> => {
  const closed = transportClosedOf(source);
  if (closed) return closed.then(ignore, ignore);
  return source.signal.aborted
    ? Promise.resolve()
    : new Promise((resolve) => {
        source.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
};

const toError = (reason: unknown): Error =>
  reason instanceof Error
    ? reason
    : failure('cancelled', 'Desktop daemon dial was cancelled.');

const isClosable = (value: unknown): value is { close(): void } =>
  typeof value === 'object' &&
  value !== null &&
  'close' in value &&
  typeof value.close === 'function';

const ROUTED_OPTIONS: ReadonlySet<string | symbol> = new Set([
  'query',
  'instruction',
  'openStream',
]);

const HANDOFF_GRACE_MS = 1_000;

const ROUTE_CLIENT_SOURCE = Symbol('electron-daemon-route-client-source');

export function routeClientSource<T extends object>(client: T): T {
  return (Reflect.get(client, ROUTE_CLIENT_SOURCE) as T | undefined) ?? client;
}

export type ElectronMainSharedLane = 'shared' | 'shared-events';

interface Routed {
  readonly caller: CanopyCallerDescriptor;
  readonly owner: AbortSignal;
  readonly lane?: ElectronMainSharedLane;
  readonly route?: { readonly id: string; readonly owner: AbortSignal };
}

const opensOnDemand = (clientInstanceId: string): boolean => {
  const lane = electronMainClientLane(clientInstanceId);
  return lane === null || lane === 'dedicated';
};

const isIdleEvictable = (clientInstanceId: string): boolean =>
  (!clientInstanceId.startsWith('electron-main:') ||
    clientInstanceId.endsWith('-relay')) &&
  electronMainClientLane(clientInstanceId) !== 'pinned';

export function createElectronDaemonConnectionService<C extends Connection>(
  options: ElectronDaemonConnectionOptions<C>,
): ElectronDaemonConnectionService<C> {
  type Entry = {
    scope: string;
    owner: AbortSignal;
    pending: Promise<ElectronDaemonSession<C>>;
    close: () => Promise<void>;
    usable: () => boolean;
    failedAt?: number;
    failedBefore?: number;
    unreachableAttempt?: number;
    generation: number;
    live: () => boolean;
    connection: () => C | null;
    refreshedOn?: C | null;
    fail: (reason: BackgroundServiceUnreachableReason) => void;
    reconnect: (
      needed: (client: C, clientInstanceId: string) => boolean,
    ) => void;
    clientInstanceId: string;
    shared: boolean;
    drained: () => Promise<void>;
    activity: Activity;
    session?: ElectronDaemonSession<C>;
  };
  type Activity = {
    lastUsed: number;
    inflight: number;
    streams: number;
    registrations: number;
    ticketed: boolean;
    settled: boolean;
    whenIdle?: () => void;
  };
  const entries = new Map<string, Entry>();
  const drains = new Set<Promise<void>>();
  const onDemandDrains = new Set<Promise<void>>();
  const retired = new WeakMap<Entry, Promise<void>>();
  const isOnDemand = (entry: Entry): boolean =>
    !entry.shared && opensOnDemand(entry.clientInstanceId);
  const roomWaiters = new Set<() => void>();
  const wakeRoomWaiters = (): void => {
    const woken = Array.from(roomWaiters);
    roomWaiters.clear();
    for (const wake of woken) wake();
  };
  const retire = (entry: Entry): Promise<void> => {
    const known = retired.get(entry);
    if (known) return known;
    const drained = entry.drained().then(ignore, ignore);
    retired.set(entry, drained);
    drains.add(drained);
    if (isOnDemand(entry)) onDemandDrains.add(drained);
    void drained.finally(() => {
      drains.delete(drained);
      onDemandDrains.delete(drained);
      wakeRoomWaiters();
    });
    return drained;
  };
  let sweeper: ReturnType<typeof setInterval> | undefined;
  const peerId = `electron-main:peer:${randomUUID()}`;
  const sharedOwner = new AbortController();
  const untilRoom = (): Promise<void> =>
    disposed
      ? Promise.resolve()
      : new Promise((resolve) => {
          roomWaiters.add(resolve);
        });
  const idle = (entry: Entry): boolean =>
    entry.failedAt !== undefined ||
    (entry.activity.settled &&
      entry.activity.inflight === 0 &&
      entry.activity.streams === 0 &&
      entry.activity.registrations === 0 &&
      !entry.activity.ticketed);
  const sweep = (): void => {
    const now = performance.now();
    let watched = false;
    for (const [key, entry] of Array.from(entries)) {
      if (entry.shared || !isIdleEvictable(entry.clientInstanceId)) continue;
      if (idle(entry) && now - entry.activity.lastUsed >= IDLE_SESSION_MS) {
        entries.delete(key);
        void entry.close().catch(ignore);
        void retire(entry);
      } else watched = true;
    }
    if (!watched && sweeper !== undefined) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  };
  const armSweep = (): void => {
    if (sweeper !== undefined || disposed) return;
    sweeper = setInterval(sweep, IDLE_SWEEP_MS);
    sweeper.unref?.();
  };
  const evictionCandidate = (): [string, Entry] | undefined => {
    const now = performance.now();
    const rank = (e: Entry): number =>
      e.failedAt !== undefined
        ? -Infinity
        : e.activity.lastUsed +
          (now - e.activity.lastUsed < HANDOFF_GRACE_MS ? 1e12 : 0);
    let best: [string, Entry] | undefined;
    for (const candidate of entries) {
      const [, entry] = candidate;
      if (!isOnDemand(entry) || retired.has(entry) || !idle(entry)) continue;
      if (!best || rank(entry) < rank(best[1])) best = candidate;
    }
    return best;
  };
  const onDemandSessions = (): number => {
    let count = onDemandDrains.size;
    for (const entry of entries.values())
      if (isOnDemand(entry) && !retired.has(entry)) count += 1;
    return count;
  };
  const admissions = new Map<string, Promise<unknown>>();
  const generations = new Map<string, number>();
  const backoffs = new Map<string, { reaches: number; tries: number }>();
  let reaches = 0;
  let answers = 0;
  let attempts = 0;
  const tries = (): number => options.retrySequence?.() ?? 0;
  const hold = (): ElectronDaemonHold => options.hold?.() ?? 'none';
  const refusalsNoted = new Map<ElectronDaemonRefusalReason, number>();
  const refuse = (reason: ElectronDaemonRefusalReason): CanopyClientError => {
    const now = performance.now();
    const noted = refusalsNoted.get(reason);
    if (noted === undefined || now - noted >= REFUSAL_NOTE_MS) {
      refusalsNoted.set(reason, now);
      let shared = 0;
      let pinned = 0;
      for (const entry of entries.values())
        if (entry.shared) shared += 1;
        else if (!isOnDemand(entry)) pinned += 1;
      options.onRefusal?.({
        reason,
        hold: hold(),
        onDemand: onDemandSessions(),
        onDemandLimit: ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS,
        pinned,
        shared,
      });
    }
    return electronDaemonRefusal();
  };
  let disposed = false;
  let disposing: Promise<void> | undefined;
  let restarts = 0;
  const observe = (event: ElectronDaemonReachability): void => {
    if (disposed) return;
    try {
      options.onReachability?.(event);
    } catch {}
  };
  async function get(
    raw: CanopyCallerDescriptor,
    owner: AbortSignal,
    {
      reprobe = false,
      replacing = [],
      acceptClient,
    }: ElectronDaemonGetOptions<C> = {},
    refuseHeld = false,
    lane?: ElectronMainSharedLane,
    attemptsWhenAsked = attempts,
  ): Promise<ElectronDaemonSession<C>> {
    if (disposed || owner.aborted)
      throw failure('cancelled', 'Desktop connection owner is closed.');
    if (!options.enabled)
      throw failure(
        'capability_unavailable',
        'Desktop daemon transport is disabled.',
      );
    const parsed = CanopyCallerDescriptorSchema.safeParse(raw);
    if (!parsed.success || parsed.data.interfaceKind !== 'desktop')
      throw failure('unauthenticated', 'Desktop caller identity is invalid.');
    const caller = parsed.data;
    const scope = stableStringify(caller);
    const key = keyFor(caller, lane);
    const existing = entries.get(key);
    if (existing?.failedAt !== undefined && hold() === 'recovery')
      throw refuse('held');
    const cached = existing?.session;
    const stale =
      existing !== undefined &&
      cached !== undefined &&
      replacing.some((named) => (sources.get(named) ?? named) === cached) &&
      !refreshedOnItsConnection(existing);
    if (stale && busy(cached)) {
      const refusal = failure(
        'cancelled',
        'The shared session is in use; retry.',
      );
      busyRefusals.set(refusal, cached);
      throw refusal;
    }
    if (
      existing?.scope === scope &&
      existing.owner === owner &&
      !stale &&
      (existing.failedAt === undefined
        ? existing.usable()
        : existing.failedBefore === answers &&
          ((existing.unreachableAttempt ?? 0) > attemptsWhenAsked ||
            (!reprobe && performance.now() - existing.failedAt < 1_000)))
    ) {
      existing.activity.lastUsed = performance.now();
      return existing.pending;
    }
    if (existing) {
      const closing = existing.close().catch(ignore);
      void retire(existing);
      await closing;
      if (entries.get(key) === existing) entries.delete(key);
    }
    const siblings = Array.from(entries).filter(
      ([other, entry]) =>
        !entry.shared && other.startsWith(`${caller.clientInstanceId}\0`),
    );
    if (siblings.length >= SESSIONS_PER_CLIENT) {
      const [oldestKey, oldest] = siblings[0];
      const closing = oldest.close().catch(ignore);
      void retire(oldest);
      await closing;
      if (entries.get(oldestKey) === oldest) entries.delete(oldestKey);
    }
    const needsRoom =
      lane === undefined && opensOnDemand(caller.clientInstanceId);
    let evicting: Promise<void> | undefined;
    while (
      needsRoom &&
      !disposed &&
      !owner.aborted &&
      onDemandSessions() >= ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS
    ) {
      const victim =
        evicting && onDemandDrains.has(evicting)
          ? undefined
          : evictionCandidate();
      if (victim) {
        entries.delete(victim[0]);
        void victim[1].close().catch(ignore);
        evicting = retire(victim[1]);
        await untilRoom();
      } else if (onDemandDrains.size > 0) await untilRoom();
      else throw refuse('no_free_session');
    }
    if (disposed || owner.aborted)
      throw failure('cancelled', 'Desktop connection owner is closed.');
    const generation = (generations.get(key) ?? 0) + 1;
    generations.set(key, generation);
    const backOff = (reason: BackgroundServiceUnreachableReason): void => {
      if (
        entries.get(key)?.generation === generation &&
        LATCHING_UNREACHABLE_REASONS.has(reason)
      )
        backoffs.set(key, { reaches, tries: tries() });
    };
    attempts += 1;
    const attempt = attempts;
    const lifetime = new AbortController();
    const launchExpiry = new AbortController();
    const activity: Activity = {
      lastUsed: performance.now(),
      inflight: 0,
      streams: 0,
      registrations: 0,
      ticketed: false,
      settled: false,
    };
    let authorityId: string;
    let setupPhase: ElectronDaemonSetupPhase = 'authority';
    let timedOutDuring: ElectronDaemonSetupPhase | undefined;
    const clients = new Set<C>();
    const replacedOnPurpose = new WeakSet<C>();
    const transports = new Map<Promise<void>, AbortSignal>();
    const tracked = new WeakSet<object>();
    const trackTransport = (source: { readonly signal: AbortSignal }): void => {
      const identity = transportClosedOf(source) ?? source;
      if (tracked.has(identity)) return;
      tracked.add(identity);
      const transport = physicalClose(source);
      transports.set(transport, source.signal);
      void transport.then(() => transports.delete(transport));
    };
    const attachments = new Set<Promise<C>>();
    let lease: CanopyClientLease<C> | undefined;
    let closing: Promise<void> | undefined;
    let releasing = false;
    const sentAcquireKeys = new Set<string>();
    const leaseCalls = createLeaseCallWatch();
    const rawClients = new WeakMap<C, C>();
    const leaseClients = new WeakMap<C, C>();
    const unwrap = (client: C): C => rawClients.get(client) ?? client;

    const leaseClient = (connected: C): C => {
      const cached = leaseClients.get(connected);
      if (cached) return cached;
      const instruction = (
        ...args: Parameters<CanopyLeaseClient['instruction']>
      ): Promise<unknown> => {
        const [name, params] = args;
        const acquireKey =
          name === 'core.client.lease.acquire' && params && '_meta' in params
            ? params._meta?.idempotencyKey
            : undefined;
        if (hold() === 'recovery') {
          const cleanup =
            releasing &&
            (name === 'core.client.lease.release' ||
              (typeof acquireKey === 'string' &&
                sentAcquireKeys.has(acquireKey)));
          if (!cleanup) return Promise.reject(refuse('held'));
        } else if (typeof acquireKey === 'string' && !connected.signal.aborted)
          sentAcquireKeys.add(acquireKey);
        return leaseCalls.sent(name, connected.instruction(...args));
      };
      const wrapped = new Proxy(connected, {
        get(target, property): unknown {
          if (property === 'instruction') return instruction;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      leaseClients.set(connected, wrapped);
      rawClients.set(wrapped, connected);
      return wrapped;
    };
    const stop = (): CanopyClientError =>
      lifetime.signal.reason instanceof CanopyClientError
        ? lifetime.signal.reason
        : failure('cancelled', 'Desktop connection owner is closed.');
    let rejectSetup = (): void => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectSetup = (): void => reject(stop());
      lifetime.signal.addEventListener('abort', rejectSetup, { once: true });
    });
    const setupBudgetMs = options.setupTimeoutMs ?? 30_000;
    let setupSettled = false;
    let setupRestarted = false;
    const expireSetup = (): void => {
      timedOutDuring = setupPhase;
      lifetime.abort(
        held()
          ? refuse('held')
          : markUnreachable(
              failure(
                'deadline_exceeded',
                'Desktop connection setup timed out.',
              ),
              'connect_timeout',
            ),
      );
    };
    let setupTimer = setTimeout(expireSetup, setupBudgetMs);
    const spawned = (): void => {
      if (setupSettled || setupRestarted || lifetime.signal.aborted) return;
      setupRestarted = true;
      clearTimeout(setupTimer);
      setupTimer = setTimeout(expireSetup, setupBudgetMs);
    };
    let restarting = false;
    const setRestarting = (next: boolean): void => {
      if (restarting === next) return;
      restarting = next;
      restarts += next ? 1 : -1;
    };
    let drained: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closing) return closing;
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = (async (): Promise<void> => {
        lifetime.abort(stop());
        if (restarting) {
          setRestarting(false);
          if (restarts === 0) observe({ kind: 'abandoned' });
        }
        owner.removeEventListener('abort', onLoss);
        try {
          releasing = true;
          await lease?.release('normal_shutdown');
        } finally {
          releasing = false;
          sentAcquireKeys.clear();
          const closings = Array.from(clients, (client) => client.close());
          await Promise.allSettled([...closings, ...Array.from(attachments)]);
          await Promise.all(closings);
        }
      })().then(() => {
        closing = Promise.resolve();
        const cached = entries.get(key);
        if (cached?.pending !== pending) return;
        const leave = (): void => {
          if (entries.get(key) !== cached) return;
          void retire(cached);
          entries.delete(key);
        };
        if (cached.failedAt === undefined) leave();
        else
          setTimeout(
            leave,
            Math.max(0, 1_000 - (performance.now() - cached.failedAt)),
          ).unref();
      });
      drained = cleanup
        .then(ignore, ignore)
        .then(() => Promise.all(Array.from(transports.keys())))
        .then(ignore);
      closing = Promise.race([
        cleanup,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                failure(
                  'deadline_exceeded',
                  'Desktop connection cleanup timed out.',
                ),
              ),
            options.cleanupTimeoutMs ?? 5_000,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      return closing;
    };
    const onLoss = (): void => {
      void close().catch(() => undefined);
    };
    let established = false;
    const held = (): boolean =>
      hold() === 'recovery' ||
      (refuseHeld && !established && hold() !== 'none');
    const connect = async (): Promise<C> => {
      if (lifetime.signal.aborted) throw stop();
      if (held()) throw refuse('held');
      let client: C;
      try {
        client = await options.attach(
          AbortSignal.any([
            launchExpiry.signal,
            lifetime.signal,
            ...(options.recovery ? [options.recovery] : []),
          ]),
          (attached?: C) => {
            if (attached) trackTransport(attached);
            if (setupPhase === 'attach') setupPhase = 'verify';
          },
          (connection) => trackTransport(connection),
          (attempt) => previousTransportsClosed(attempt),
          spawned,
        );
      } catch (error) {
        if (lifetime.signal.aborted) throw error;
        if (held()) throw refuse('held');
        const reason = options.isRestartRefusal?.(error)
          ? null
          : attachFailureReason(error);
        throw reason ? markUnreachable(error, reason) : error;
      }
      clients.add(client);
      trackTransport(client);
      client.signal.addEventListener('abort', () => clients.delete(client), {
        once: true,
      });
      if (client.signal.aborted) clients.delete(client);
      const refused = lifetime.signal.aborted
        ? failure('cancelled', 'Desktop daemon authority is unavailable.')
        : held()
          ? refuse('held')
          : client.identity.authorityId !== authorityId ||
              client.identity.profile === 'worker'
            ? markUnreachable(
                failure(
                  'failed_precondition',
                  'Desktop daemon authority is unavailable.',
                ),
                'start_failed',
              )
            : undefined;
      if (refused) {
        await client.close();
        throw refused;
      }
      if (acceptClient && !acceptClient(client)) {
        await client.close();
        throw refuse('client_not_accepted');
      }
      client.signal.addEventListener(
        'abort',
        () => {
          if (
            !lifetime.signal.aborted &&
            !replacedOnPurpose.has(client) &&
            (lease === undefined || unwrap(lease.client) === client)
          ) {
            setRestarting(true);
            observe({ kind: 'lost' });
          }
        },
        { once: true },
      );
      if (!client.signal.aborted) {
        setRestarting(false);
        answers += 1;
        observe({ kind: 'reached' });
      }
      return client;
    };
    const previousTransportsClosed = (attempt?: AbortSignal): Promise<void> => {
      const open = Array.from(transports.keys());
      if (open.length === 0) return Promise.resolve();
      const signals = attempt ? [lifetime.signal, attempt] : [lifetime.signal];
      const reason = (): Error =>
        lifetime.signal.aborted ? stop() : toError(attempt?.reason ?? stop());
      if (signals.some((signal) => signal.aborted))
        return Promise.reject(reason());
      return new Promise<void>((resolve, reject) => {
        const settle = (): void => {
          for (const signal of signals)
            signal.removeEventListener('abort', fail);
        };
        const fail = (): void => {
          settle();
          reject(reason());
        };
        for (const signal of signals)
          signal.addEventListener('abort', fail, { once: true });
        void Promise.all(open)
          .finally(settle)
          .then(() => resolve(), reject);
      });
    };
    const attach = (): Promise<C> => {
      const task = previousTransportsClosed().then(connect);
      attachments.add(task);
      void task.then(
        () => attachments.delete(task),
        () => attachments.delete(task),
      );
      return task;
    };
    const setup = (async (): Promise<ElectronDaemonSession<C>> => {
      try {
        authorityId =
          typeof options.authorityId === 'string'
            ? options.authorityId
            : await options.authorityId(lifetime.signal);
      } catch (error) {
        throw lifetime.signal.aborted
          ? error
          : markUnreachable(error, 'host_unavailable');
      }
      if (caller.authorityId !== authorityId)
        throw failure(
          'failed_precondition',
          'Desktop caller selected a different authority.',
        );
      setupPhase = 'attach';
      const client = await attach();
      let registryClient = client;
      let registry = createCanopyAuthorityRegistry({ primary: client });
      const trackClose = (handle: unknown): unknown => {
        if (
          typeof handle !== 'object' ||
          handle === null ||
          !('close' in handle) ||
          typeof handle.close !== 'function'
        )
          return handle;
        let open = true;
        return new Proxy(handle, {
          get(target, property): unknown {
            const value: unknown = Reflect.get(target, property, target);
            if (property === 'close' && typeof value === 'function')
              return (...args: unknown[]): unknown => {
                if (open) {
                  open = false;
                  activity.streams -= 1;
                  activity.lastUsed = performance.now();
                }
                return Reflect.apply(value, target, args);
              };
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      const fence = (connected: C): C => {
        const signal = AbortSignal.any([connected.signal, lifetime.signal]);
        const handler: ProxyHandler<object> = {
          get(target, key): unknown {
            const value: unknown = Reflect.get(target, key, target);
            if (key === 'signal') return signal;
            if (
              key === 'connection' &&
              typeof value === 'object' &&
              value !== null
            )
              return new Proxy(value, handler);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]): unknown => {
              const outbound = OUTBOUND_CALLS.has(key);
              activity.lastUsed = performance.now();
              const streams = key === 'openStream' || key === 'openChannel';
              const refused = lifetime.signal.aborted
                ? stop()
                : outbound && hold() === 'recovery'
                  ? refuse('held')
                  : undefined;
              if (refused) {
                if (outbound)
                  return Promise.reject(markPreForwardRefusal(refused));
                throw refused;
              }
              if (
                key === 'instruction' &&
                args[0] === 'core.client.window.issue'
              )
                activity.ticketed = true;
              const result: unknown = Reflect.apply(value, target, args);
              if (!(result instanceof Promise)) return result;
              if (streams) {
                activity.streams += 1;
                return result
                  .then(
                    (handle: unknown) => trackClose(handle),
                    (error: unknown) => {
                      activity.streams -= 1;
                      throw error;
                    },
                  )
                  .finally(() => {
                    if (lifetime.signal.aborted) throw stop();
                  });
              }
              const counted = outbound;
              if (counted) activity.inflight += 1;
              const settle = (): void => {
                if (counted) {
                  activity.inflight -= 1;
                  activity.lastUsed = performance.now();
                  if (activity.inflight === 0) activity.whenIdle?.();
                }
              };
              return result.then(
                (value: unknown) => {
                  settle();
                  if (lifetime.signal.aborted) throw stop();
                  return value;
                },
                (error: unknown) => {
                  settle();
                  if (lifetime.signal.aborted && !isCanopyInvalidResult(error))
                    throw stop();
                  throw error;
                },
              );
            };
          },
        };
        return new Proxy<C>(connected, handler);
      };
      if (held()) {
        lifetime.abort(refuse('held'));
        throw stop();
      }
      let guardedClient = fence(client);
      let awaitingReplacementLease = false;
      const ownedLease = (lease = createCanopyClientLease({
        client: leaseClient(client),
        attach: () => {
          awaitingReplacementLease = true;
          return attach().then(leaseClient);
        },
        identity: {
          clientInstanceId: caller.clientInstanceId,
          interfaceKind: 'desktop',
          label: options.lease?.label ?? 'Desktop',
        },
        renewalIntervalMs: 15_000,
        presence: () => ({
          interactive: options.lease?.interactive ?? true,
          foreground: options.lease?.foreground ?? false,
        }),
        onActive: () => {
          awaitingReplacementLease = false;
          reaches += 1;
          answers += 1;
          if (!disposed) options.onLeaseActive?.(unwrap(ownedLease.client));
        },
        onError: (error) => {
          if (lifetime.signal.aborted) return;
          if (ownedLease.state === 'reconnecting') return;
          if (!established || ownedLease.state !== 'failed') return;
          established = false;
          const diagnosed = daemonUnreachableReason(error);
          const replacementTimedOut =
            awaitingReplacementLease &&
            error.payload.kind === 'deadline_exceeded' &&
            error.payload.code === undefined &&
            canopyDaemonRefusal(error) === null &&
            hold() === 'none';
          if (
            !isElectronDaemonRefusal(error) &&
            (diagnosed !== null ||
              ownedLease.client.signal.aborted ||
              replacementTimedOut)
          ) {
            setRestarting(false);
            const reason =
              diagnosed !== null && DIAGNOSED_UNREACHABLE_REASONS.has(diagnosed)
                ? diagnosed
                : 'reconnect_failed';
            backOff(reason);
            const mayPass =
              reason === 'reconnect_failed' &&
              (replacementTimedOut || attemptMayPass(error));
            observe({
              kind: 'unreachable',
              reason,
              ...(mayPass && { mayPass }),
            });
          }
          if (isElectronDaemonRefusal(error)) return;
          if (hold() !== 'recovery')
            leaseCalls.logLost(error, !ownedLease.client.signal.aborted);
          const lost = failure(
            'unavailable',
            "The background service didn't renew this connection's lease.",
          );
          lossCauses.set(lost, error);
          if (replacementTimedOut) launchExpiry.abort(error);
          lifetime.abort(
            hold() === 'recovery'
              ? refuse('held')
              : markUnreachable(lost, 'connection_lost'),
          );
          for (const socket of Array.from(clients))
            void socket.close().catch(ignore);
          void close().catch(ignore);
        },
      }));
      setupPhase = 'lease';
      try {
        await ownedLease.acquire();
      } catch (error) {
        const settled =
          lifetime.signal.aborted || isElectronDaemonRefusal(error);
        if (!settled && ownedLease.client.signal.aborted)
          throw markUnreachable(error, 'connection_lost');
        if (
          !settled &&
          !held() &&
          error instanceof CanopyClientError &&
          error.payload.kind === 'deadline_exceeded'
        ) {
          timedOutDuring = 'lease';
          throw markUnreachable(error, 'connect_timeout');
        }
        throw error;
      }
      if (lifetime.signal.aborted) throw stop();
      if (held()) {
        lifetime.abort(refuse('held'));
        throw stop();
      }
      established = true;
      return {
        signal: lifetime.signal,
        get client(): C {
          if (lifetime.signal.aborted) throw markPreForwardRefusal(stop());
          try {
            const adopted = unwrap(ownedLease.client);
            if (registryClient !== adopted) {
              registryClient = adopted;
              registry = createCanopyAuthorityRegistry({
                primary: registryClient,
              });
              guardedClient = fence(registryClient);
            }
            registry.resolve({
              mode: 'authority',
              authorityId,
            });
          } catch (error) {
            throw ownedLease.client.signal.aborted
              ? markUnreachable(error, 'connection_lost')
              : error;
          }
          return guardedClient;
        },
        lease: {
          register: (key, issue) => {
            const inUse = key !== CLOUD_ACCOUNT_REGISTRATION;
            if (inUse) activity.registrations += 1;
            const remove = ownedLease.register(key, (held, client) =>
              issue(held, fence(unwrap(client))),
            );
            let registered = true;
            return (): void => {
              if (registered) {
                registered = false;
                if (inUse) {
                  activity.registrations -= 1;
                  activity.lastUsed = performance.now();
                }
              }
              remove();
            };
          },
          get state(): CanopyClientLease<C>['state'] {
            return ownedLease.state;
          },
          get lease(): CanopyClientLease<C>['lease'] {
            return ownedLease.lease;
          },
        },
        close,
      };
    })();
    const pending: Promise<ElectronDaemonSession<C>> = Promise.race([
      setup,
      cancelled,
    ]).finally(() => {
      setupSettled = true;
      clearTimeout(setupTimer);
      lifetime.signal.removeEventListener('abort', rejectSetup);
    });
    const entry: Entry = {
      scope,
      owner,
      pending,
      close,
      usable: () =>
        !lifetime.signal.aborted &&
        lease?.state !== 'failed' &&
        lease?.state !== 'released',
      generation,
      live: () =>
        !lifetime.signal.aborted &&
        lease?.state === 'active' &&
        !lease.client.signal.aborted,
      connection: () =>
        lease && !lifetime.signal.aborted && !lease.client.signal.aborted
          ? lease.client
          : null,
      fail: backOff,
      reconnect: (needed) => {
        const reconnectOnceIdle = (): void => {
          const connected = lease && unwrap(lease.client);
          if (
            connected === undefined ||
            lifetime.signal.aborted ||
            connected.signal.aborted ||
            !needed(connected, caller.clientInstanceId)
          )
            activity.whenIdle = undefined;
          else if (activity.inflight > 0) activity.whenIdle = reconnectOnceIdle;
          else {
            activity.whenIdle = undefined;
            replacedOnPurpose.add(connected);
            void connected.close().catch(ignore);
          }
        };
        reconnectOnceIdle();
      },
      clientInstanceId: caller.clientInstanceId,
      shared: lane !== undefined,
      drained: () => {
        if (!drained) void close().catch(ignore);
        return drained ?? Promise.resolve();
      },
      activity,
    };
    entries.set(key, entry);
    if (!entry.shared && isIdleEvictable(caller.clientInstanceId)) armSweep();
    void pending.then(
      (session) => {
        entry.session = session;
        if (replacing.length > 0) entry.refreshedOn = entry.connection();
        activity.settled = true;
        activity.lastUsed = performance.now();
      },
      () => {
        activity.settled = true;
      },
    );
    owner.addEventListener('abort', onLoss, { once: true });
    if (owner.aborted) onLoss();
    void pending.catch(async (error: unknown) => {
      entry.failedAt = performance.now();
      entry.failedBefore = answers;
      const reason = daemonUnreachableReason(error);
      if (reason) {
        entry.unreachableAttempt = attempt;
        const shown =
          restarting && !DIAGNOSED_UNREACHABLE_REASONS.has(reason)
            ? 'reconnect_failed'
            : reason;
        setRestarting(false);
        backOff(shown);
        const launch = serviceExitFacts(error);
        observe({
          kind: 'unreachable',
          reason: shown,
          ...(launch && { launch }),
          ...((shown === 'reconnect_failed' || shown === 'start_failed') &&
            attemptMayPass(error) && { mayPass: true }),
        });
        try {
          options.onSetupFailure?.(
            error,
            reason,
            reason === 'connect_timeout'
              ? (timedOutDuring ?? setupPhase)
              : undefined,
          );
        } catch {}
      }
      await close().catch(() => undefined);
    });
    return pending;
  }
  function admit<T>(
    caller: CanopyCallerDescriptor,
    run: () => Promise<T>,
    lane?: ElectronMainSharedLane,
  ): Promise<T> {
    const slot = lane
      ? `${caller.clientInstanceId}\0${lane}`
      : caller.clientInstanceId;
    const previous = admissions.get(slot) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    admissions.set(slot, next);
    void next
      .finally(() => {
        if (admissions.get(slot) === next) admissions.delete(slot);
      })
      .catch(() => undefined);
    return next;
  }
  async function observed(
    caller: CanopyCallerDescriptor,
    session: Promise<ElectronDaemonSession<C>>,
  ): Promise<ElectronDaemonSession<C>> {
    const resolved = await session;
    try {
      options.onSession?.(resolved, caller);
    } catch {}
    return resolved;
  }
  function route(raw: CanopyCallerDescriptor, owner: AbortSignal): Routed {
    const parsed = CanopyCallerDescriptorSchema.safeParse(raw);
    if (!parsed.success || parsed.data.interfaceKind !== 'desktop')
      return { caller: raw, owner };
    const lane = electronMainClientLane(parsed.data.clientInstanceId);
    if (lane !== 'shared' && lane !== 'shared-events')
      return { caller: raw, owner };
    return {
      caller: {
        principalId: SHARED_PRINCIPAL_ID,
        clientInstanceId: peerId,
        authorityId: parsed.data.authorityId,
        interfaceKind: 'desktop',
        grants: [],
      },
      owner: sharedOwner.signal,
      lane,
      route: { id: parsed.data.clientInstanceId, owner },
    };
  }
  let viewSeq = 0;
  const sources = new WeakMap<object, ElectronDaemonSession<C>>();
  const refreshedOnItsConnection = ({
    refreshedOn,
    connection,
  }: Entry): boolean => {
    if (refreshedOn === undefined) return false;
    const current = connection();
    return current === null || refreshedOn === current;
  };
  const calls = new WeakMap<
    ElectronDaemonSession<C>,
    Set<{ readonly life: AbortSignal }>
  >();
  const busy = (session: ElectronDaemonSession<C>): boolean =>
    Array.from(calls.get(session) ?? []).some(({ life }) => !life.aborted);
  const idlers = new WeakMap<ElectronDaemonSession<C>, Set<() => void>>();
  const settle = (session: ElectronDaemonSession<C>): void => {
    if (!busy(session))
      for (const wake of Array.from(idlers.get(session) ?? [])) wake();
  };
  const views = new WeakMap<
    ElectronDaemonSession<C>,
    WeakMap<AbortSignal, Map<string, ElectronDaemonSession<C>>>
  >();
  function view(
    session: ElectronDaemonSession<C>,
    { id, owner }: NonNullable<Routed['route']>,
  ): ElectronDaemonSession<C> {
    let byOwner = views.get(session);
    if (!byOwner)
      views.set(
        session,
        (byOwner = new WeakMap<
          AbortSignal,
          Map<string, ElectronDaemonSession<C>>
        >()),
      );
    let byId = byOwner.get(owner);
    if (!byId)
      byOwner.set(owner, (byId = new Map<string, ElectronDaemonSession<C>>()));
    const cached = byId.get(id);
    if (cached) return cached;
    const closed = (): CanopyClientError =>
      failure('cancelled', 'Desktop connection owner is closed.');
    if (owner.aborted) throw closed();
    const token = (viewSeq += 1);
    const routeLife = new AbortController();
    const life = routeLife.signal;
    const removals = new Set<() => void>();
    const streams = new Set<{ close(): void }>();
    const end = (): void => {
      owner.removeEventListener('abort', end);
      session.signal.removeEventListener('abort', forget);
      if (!life.aborted) routeLife.abort();
      settle(session);
      for (const remove of Array.from(removals)) remove();
      for (const stream of Array.from(streams)) {
        streams.delete(stream);
        try {
          stream.close();
        } catch {}
      }
      if (byId?.get(id) === handle) byId.delete(id);
    };
    const forget = (): void => end();
    if (session.signal.aborted) {
      const reason =
        session.signal.reason instanceof CanopyClientError
          ? session.signal.reason
          : closed();
      throw owner.aborted ? reason : markPreForwardRefusal(reason);
    }
    owner.addEventListener('abort', end, { once: true });
    session.signal.addEventListener('abort', forget, { once: true });
    const track = (answer: unknown): unknown => {
      if (!isClosable(answer)) return answer;
      const stream = answer;
      if (life.aborted) {
        stream.close();
        throw closed();
      }
      streams.add(stream);
      return new Proxy(stream, {
        get(target, property): unknown {
          const value: unknown = Reflect.get(target, property, target);
          if (property === 'close' && typeof value === 'function')
            return (...args: unknown[]): unknown => {
              streams.delete(stream);
              return Reflect.apply(value, target, args);
            };
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const routeOptions = (options: unknown): Record<string, unknown> => {
      const given: Record<string, unknown> =
        typeof options === 'object' && options !== null ? { ...options } : {};
      const signal = given.signal;
      given.signal =
        signal instanceof AbortSignal ? AbortSignal.any([signal, life]) : life;
      const onFrame = given.onFrame;
      if (typeof onFrame === 'function')
        given.onFrame = (frame: unknown): void => {
          if (!life.aborted) Reflect.apply(onFrame, undefined, [frame]);
        };
      return given;
    };
    const fenceHandler = (signal?: AbortSignal): ProxyHandler<object> => ({
      get(inner, key): unknown {
        if (key === ROUTE_CLIENT_SOURCE) return inner;
        if (key === 'signal' && signal) return signal;
        const value: unknown = Reflect.get(inner, key, inner);
        if (key === 'connection' && typeof value === 'object' && value !== null)
          return new Proxy(value, fenceHandler());
        if (typeof value !== 'function') return value;
        if (key === 'close')
          return (): Promise<void> => {
            end();
            return Promise.resolve();
          };
        return (...args: unknown[]): unknown => {
          if (life.aborted) {
            if (OUTBOUND_CALLS.has(key))
              return Promise.reject(markPreForwardRefusal(closed()));
            throw closed();
          }
          const routed = ROUTED_OPTIONS.has(key)
            ? [args[0], args[1], routeOptions(args[2]), ...args.slice(3)]
            : args;
          const result: unknown = Reflect.apply(value, inner, routed);
          if (!(result instanceof Promise)) return result;
          let pending = calls.get(session);
          if (!pending) calls.set(session, (pending = new Set()));
          const call = { life };
          pending.add(call);
          const done = (): void => {
            pending.delete(call);
            settle(session);
          };
          void result.then(done, done);
          const opens = key === 'openStream' || key === 'openChannel';
          return result.then((answer: unknown) => {
            if (opens) return track(answer);
            if (life.aborted) throw closed();
            return answer;
          });
        };
      },
    });
    const fenced = new WeakMap<C, C>();
    const routeFence = (client: C): C => {
      const known = fenced.get(client);
      if (known) return known;
      const wrapped = new Proxy<C>(
        client,
        fenceHandler(AbortSignal.any([client.signal, life])),
      );
      fenced.set(client, wrapped);
      return wrapped;
    };
    const handle: ElectronDaemonSession<C> = {
      signal: AbortSignal.any([session.signal, life]),
      get client(): C {
        if (life.aborted) throw markPreForwardRefusal(closed());
        return routeFence(session.client);
      },
      lease: {
        register: (key, issue) => {
          if (life.aborted) throw closed();
          const remove = session.lease.register(
            JSON.stringify([id, token, key]),
            (held, client) =>
              life.aborted
                ? Promise.reject(closed())
                : issue(held, routeFence(client)),
          );
          const removal = (): void => {
            removals.delete(removal);
            remove();
          };
          if (life.aborted) removal();
          else removals.add(removal);
          return removal;
        },
        get state(): CanopyClientLease<C>['state'] {
          return session.lease.state;
        },
        get lease(): CanopyClientLease<C>['lease'] {
          return session.lease.lease;
        },
      },
      close: (): Promise<void> => {
        end();
        return Promise.resolve();
      },
    };
    byId.set(id, handle);
    sources.set(handle, session);
    return handle;
  }
  const cancelledError = (): CanopyClientError =>
    failure('cancelled', 'Desktop connection owner is closed.');
  const cancelledRoute = (): Promise<never> => Promise.reject(cancelledError());
  return {
    get(raw, requester, getOptions): Promise<ElectronDaemonSession<C>> {
      const routed = route(raw, requester);
      if (routed.route?.owner.aborted) return cancelledRoute();
      const { caller, owner, lane } = routed;
      const asked = attempts;
      return admit(
        caller,
        () =>
          observed(caller, get(caller, owner, getOptions, false, lane, asked)),
        lane,
      )
        .then((session) =>
          routed.route ? view(session, routed.route) : session,
        )
        .catch((error: unknown): never => {
          if (requester.aborted) throw cancelledError();
          if (hold() === 'recovery' && daemonUnreachableReason(error) !== null)
            throw refuse('held');
          if (
            error instanceof CanopyClientError &&
            error.payload.kind === 'cancelled' &&
            !isElectronDaemonPreForwardRefusal(error)
          )
            throw markPreForwardRefusal(error);
          throw error;
        });
    },
    idle(named, requester): Promise<boolean> {
      const refused = busyRefusals.get(named);
      const session = (refused ?? sources.get(named)) as
        | ElectronDaemonSession<C>
        | undefined;
      if (!session || requester.aborted) return Promise.resolve(false);
      if (!busy(session)) return Promise.resolve(true);
      let wakes = idlers.get(session);
      if (!wakes) idlers.set(session, (wakes = new Set()));
      const waiting = wakes;
      return new Promise((resolve) => {
        const wake = (): void => {
          waiting.delete(wake);
          requester.removeEventListener('abort', wake);
          resolve(!requester.aborted);
        };
        waiting.add(wake);
        requester.addEventListener('abort', wake, { once: true });
      });
    },
    reconnect(needed): void {
      for (const entry of Array.from(entries.values())) entry.reconnect(needed);
    },
    acquire(raw, requester): Promise<ElectronDaemonAcquired<C>> {
      const routed = route(raw, requester);
      if (routed.route?.owner.aborted) return cancelledRoute();
      const { caller, owner, lane } = routed;
      return admit(
        caller,
        async () => {
          if (hold() !== 'none') throw refuse('held');
          const parsed = CanopyCallerDescriptorSchema.safeParse(caller);
          const key = parsed.success ? keyFor(parsed.data, lane) : '';
          const backoff = backoffs.get(key);
          const lifted =
            backoff !== undefined &&
            (backoff.reaches !== reaches || backoff.tries !== tries());
          if (backoff && !lifted) throw refuse('backoff');
          const before = entries.get(key);
          const session = await observed(
            caller,
            get(caller, owner, { reprobe: lifted }, true, lane),
          );
          const entry = entries.get(key);
          if (
            hold() !== 'none' ||
            !entry?.live() ||
            backoffs.get(key) !== backoff
          ) {
            if (
              entry &&
              (entry !== before || (hold() !== 'none' && !entry.shared))
            ) {
              const closing = entry.close().catch(ignore);
              void retire(entry);
              if (entries.get(key) === entry) entries.delete(key);
              await closing;
            }
            throw refuse('changed_while_connecting');
          }
          backoffs.delete(key);
          return {
            session: routed.route ? view(session, routed.route) : session,
            generation: entry.generation,
            fail: entry.fail,
          };
        },
        lane,
      ).catch((error: unknown): never => {
        throw requester.aborted ? cancelledError() : error;
      });
    },
    dispose(): Promise<void> {
      disposed = true;
      sharedOwner.abort();
      wakeRoomWaiters();
      if (sweeper !== undefined) clearInterval(sweeper);
      sweeper = undefined;
      disposing ??= (async (): Promise<void> => {
        const owned = Array.from(entries.values());
        entries.clear();
        const closings = owned.map((entry) => entry.close());
        owned.forEach((entry) => void retire(entry));
        const outcomes = await Promise.allSettled(closings);
        let bound: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(Array.from(drains)),
          new Promise<void>((resolve) => {
            bound = setTimeout(resolve, options.cleanupTimeoutMs ?? 5_000);
          }),
        ]);
        clearTimeout(bound);
        await Promise.allSettled(Array.from(admissions.values()));
        const failed = outcomes.find(
          (outcome): outcome is PromiseRejectedResult =>
            outcome.status === 'rejected',
        );
        if (failed) throw failed.reason;
      })();
      return disposing;
    },
  };
}

type RouteSessionClient = Connection & {
  readonly manifest: { has(kind: 'operations', name: string): boolean };
};

type RouteHandoverResult = 'adopted' | 'failed' | 'timed_out' | 'aborted';

interface RouteHandoverReattach<C extends RouteSessionClient> {
  readonly entry: ElectronDaemonSession<C>;
  readonly handoverState: RouteHandoverResult;
}

export interface ElectronDaemonRouteSessionOptions<
  C extends RouteSessionClient,
> {
  readonly operations: readonly string[];
  readonly clientInstanceId: string;
  readonly grants: CanopyCallerDescriptor['grants'];
  readonly selected: () => boolean;
  readonly unavailable: (cause?: unknown) => Error;
  readonly notOffered: () => Error;
  readonly connections: () => Pick<
    ElectronDaemonConnectionService<C>,
    'get' | 'idle'
  >;
  readonly filesContext: () => Promise<{
    readonly authorityId: string;
    readonly canonicalDataRoot: string;
  }>;
  readonly sameDataRoot: (canonicalDataRoot: string) => Promise<boolean>;
  readonly health: {
    readonly isLatched: () => boolean;
    readonly enableConsumer: () => void;
    readonly noteFallback: (reason: BackgroundServiceUnreachableReason) => void;
  };
  readonly onLeaseActive: (listener: () => void) => () => void;
  readonly adoptOwner: () => Promise<unknown>;
  readonly isAnotherBuild: (identity: C['identity']) => boolean;
  readonly handoverBoundMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly outcomeUnknownOperations?: readonly string[];
  readonly deadlineReplyGraceMs?: number;
}

export interface ElectronDaemonRouteSessions<C extends RouteSessionClient> {
  run<T>(
    operation: string,
    call: (
      session: C,
      options: {
        readonly metadata: { readonly deadlineAt: string };
        readonly signal: AbortSignal;
      },
    ) => Promise<T>,
  ): Promise<T>;
  ownerAdoptedGeneration(): number;
  onOwnerAdopted(listener: () => void): () => void;
  setHandoverBoundMsForTests(ms: number): void;
  setRpcTimeoutMsForTests(ms: number): void;
  resetForTests(): void;
}

function routeErrorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';
const LEASE_EXPIRED_MESSAGE = 'The client lease expired.';
const LEASE_RELEASED_MESSAGE = 'The client lease was released.';
const LEASE_MOVED_MESSAGE = 'The client lease moved to another connection.';

function isLeaseRefusal(error: unknown): boolean {
  const payload = routeErrorPayload(error);
  if (!payload || payload.code !== undefined) return false;
  if (
    payload.kind === 'not_found' &&
    (payload.message === LEASE_REQUIRED_MESSAGE ||
      payload.message === LEASE_EXPIRED_MESSAGE)
  ) {
    return true;
  }
  if (
    payload.kind === 'failed_precondition' &&
    payload.message === LEASE_MOVED_MESSAGE
  ) {
    return true;
  }
  return (
    payload.kind === 'cancelled' && payload.message === LEASE_RELEASED_MESSAGE
  );
}

async function waitUntilClockAtLeast(targetMs: number): Promise<void> {
  while (Date.now() < targetMs) {
    const remaining = Math.max(1, targetMs - Date.now());
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, remaining);
      timer.unref?.();
    });
  }
}

export function createElectronDaemonRouteSessions<C extends RouteSessionClient>(
  options: ElectronDaemonRouteSessionOptions<C>,
): ElectronDaemonRouteSessions<C> {
  const defaultHandoverBoundMs = options.handoverBoundMs ?? 5_000;
  const defaultRpcTimeoutMs = options.rpcTimeoutMs ?? 10_000;
  const outcomeUnknownOperations = new Set(
    options.outcomeUnknownOperations ?? [],
  );
  const defaultDeadlineReplyGraceMs = options.deadlineReplyGraceMs ?? 250;
  const { unavailable, health } = options;
  let owner = new AbortController();
  let handoverBoundMs = defaultHandoverBoundMs;
  let rpcTimeoutMs = defaultRpcTimeoutMs;
  let adoptedGeneration = 0;
  const adoptedListeners = new Set<() => void>();
  let inFlightHandoverReattach: Promise<RouteHandoverReattach<C>> | null = null;
  const activeInitialGets = new Set<Promise<ElectronDaemonSession<C>>>();
  let latestOfferedSession: ElectronDaemonSession<C> | null = null;
  let latestOfferedClient: C | null = null;
  let latestOfferedLeaseId: string | null = null;
  let sawRetryableFailureSinceLeaseReady = false;
  let stopLeaseActiveListener: (() => void) | null = null;

  const offersRoute = (client: C): boolean =>
    options.operations.some((operation) =>
      client.manifest.has('operations', operation),
    );

  function notifyOwnerAdopted(): void {
    adoptedGeneration += 1;
    for (const listener of Array.from(adoptedListeners)) {
      try {
        listener();
      } catch {}
    }
  }

  function isTransientCancelled(error: unknown): boolean {
    const payload = routeErrorPayload(error);
    return (
      !owner.signal.aborted &&
      payload?.kind === 'cancelled' &&
      payload.code === undefined
    );
  }

  function readLiveSessionClient(entry: ElectronDaemonSession<C>): C | null {
    try {
      const client = entry.client;
      return client.signal.aborted ? null : client;
    } catch (error) {
      if (isTransientCancelled(error)) {
        return null;
      }
      throw error;
    }
  }

  function handleLeaseActive(): void {
    if (owner.signal.aborted) return;
    const session = latestOfferedSession;
    if (session === null || session.signal?.aborted) return;
    if (session.lease !== undefined && session.lease.state !== 'active') {
      return;
    }
    const client = readLiveSessionClient(session);
    if (client === null || !offersRoute(client)) return;
    const leaseId = session.lease?.lease?.leaseId ?? null;
    if (client === latestOfferedClient && leaseId === latestOfferedLeaseId)
      return;
    latestOfferedClient = client;
    latestOfferedLeaseId = leaseId;
    sawRetryableFailureSinceLeaseReady = false;
    notifyOwnerAdopted();
  }

  function ensureLeaseActiveListener(): void {
    if (stopLeaseActiveListener !== null) return;
    stopLeaseActiveListener = options.onLeaseActive(handleLeaseActive);
  }

  function recordOfferedSession(
    entry: ElectronDaemonSession<C>,
    client: C,
  ): boolean {
    if (!offersRoute(client)) return false;
    const leaseId =
      entry.lease?.state === 'active'
        ? (entry.lease.lease?.leaseId ?? null)
        : null;
    const recovered =
      sawRetryableFailureSinceLeaseReady &&
      leaseId !== null &&
      latestOfferedSession !== null &&
      (latestOfferedSession !== entry ||
        latestOfferedClient !== client ||
        latestOfferedLeaseId !== leaseId);
    latestOfferedSession = entry;
    latestOfferedClient = client;
    if (leaseId !== null) latestOfferedLeaseId = leaseId;
    ensureLeaseActiveListener();
    if (recovered) {
      sawRetryableFailureSinceLeaseReady = false;
      notifyOwnerAdopted();
    }
    return recovered;
  }

  async function awaitBoundedOwnerHandover(
    signal: AbortSignal,
    onLateAdopted?: () => void,
  ): Promise<RouteHandoverResult> {
    if (signal.aborted) return 'aborted';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let timedOut = false;
    const bound = new Promise<RouteHandoverResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve('timed_out');
      }, handoverBoundMs);
      timer.unref?.();
      onAbort = (): void => resolve('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const handover: Promise<RouteHandoverResult> = options.adoptOwner().then(
        () => {
          if (timedOut && !signal.aborted) {
            onLateAdopted?.();
          }
          return 'adopted' as const;
        },
        () => 'failed' as const,
      );
      return await Promise.race([handover, bound]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  async function awaitWithAbortSignal<T>(
    operation: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    void operation.catch(() => undefined);
    if (signal.aborted) {
      throw unavailable();
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        reject(unavailable());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      operation.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  function notifyIfOfferedLate<T>(
    promise: Promise<T>,
    extractEntry: (value: T) => ElectronDaemonSession<C>,
    operation: string,
    currentOwner: AbortController,
  ): void {
    void promise
      .then((value) => {
        if (currentOwner.signal.aborted) return;
        const lateEntry = extractEntry(value);
        const lateClient = readLiveSessionClient(lateEntry);
        if (
          lateClient?.manifest.has('operations', operation) &&
          !recordOfferedSession(lateEntry, lateClient)
        ) {
          sawRetryableFailureSinceLeaseReady = false;
          notifyOwnerAdopted();
        }
      })
      .catch(() => undefined);
  }

  let deferredRefresh: Promise<void> | null = null;
  function refreshAfterAdoption(
    caller: CanopyCallerDescriptor,
    replacing: readonly ElectronDaemonSession<C>[],
    currentOwner: AbortController,
  ): void {
    if (deferredRefresh !== null || currentOwner.signal.aborted) return;
    const connections = options.connections();
    const refresh = (async (): Promise<void> => {
      for (;;) {
        let lateEntry: ElectronDaemonSession<C>;
        try {
          lateEntry = await connections.get(caller, currentOwner.signal, {
            reprobe: true,
            replacing,
          });
        } catch (error) {
          if (
            routeErrorPayload(error)?.kind !== 'cancelled' ||
            !(await connections.idle?.(error as object, currentOwner.signal))
          )
            return;
          continue;
        }
        if (currentOwner.signal.aborted) return;
        const lateClient = readLiveSessionClient(lateEntry);
        if (lateClient && offersRoute(lateClient)) {
          if (!recordOfferedSession(lateEntry, lateClient)) {
            sawRetryableFailureSinceLeaseReady = false;
            notifyOwnerAdopted();
          }
          return;
        }
        await lateEntry.close().catch(() => undefined);
        return;
      }
    })().catch(() => undefined);
    deferredRefresh = refresh;
    void refresh.finally(() => {
      if (deferredRefresh === refresh) deferredRefresh = null;
    });
  }

  function linkOwnerAbort(controller: AbortController): () => void {
    const onOwnerAbort = (): void => {
      controller.abort(owner.signal.reason);
    };
    if (owner.signal.aborted) {
      controller.abort(owner.signal.reason);
      return () => undefined;
    }
    owner.signal.addEventListener('abort', onOwnerAbort, { once: true });
    return () => {
      owner.signal.removeEventListener('abort', onOwnerAbort);
    };
  }

  function startOrJoinHandoverReattach(
    caller: CanopyCallerDescriptor,
    staleEntry: ElectronDaemonSession<C>,
  ): Promise<RouteHandoverReattach<C>> {
    if (inFlightHandoverReattach !== null) {
      return inFlightHandoverReattach;
    }
    const currentOwner = owner;
    const pendingPreHandoverGets = Array.from(activeInitialGets);
    const replacing: ElectronDaemonSession<C>[] = [staleEntry];
    const promise = (async (): Promise<RouteHandoverReattach<C>> => {
      await staleEntry.close().catch(() => undefined);
      const handoverState = await awaitBoundedOwnerHandover(
        currentOwner.signal,
        () => refreshAfterAdoption(caller, replacing, currentOwner),
      );
      if (
        handoverState === 'timed_out' ||
        handoverState === 'aborted' ||
        currentOwner.signal.aborted
      ) {
        throw unavailable();
      }
      for (const pendingGet of pendingPreHandoverGets) {
        const preEntry = await pendingGet.catch(() => null);
        if (preEntry && preEntry !== staleEntry) {
          const preClient = readLiveSessionClient(preEntry);
          if (preClient && !offersRoute(preClient)) {
            replacing.push(preEntry);
            await preEntry.close().catch(() => undefined);
          }
        }
      }
      if (currentOwner.signal.aborted) {
        throw unavailable();
      }
      let entry: ElectronDaemonSession<C>;
      try {
        entry = await options.connections().get(caller, currentOwner.signal, {
          reprobe: true,
          replacing: handoverState === 'adopted' ? replacing : [],
        });
      } catch (error) {
        if (
          !currentOwner.signal.aborted &&
          routeErrorPayload(error)?.kind === 'cancelled'
        ) {
          if (handoverState === 'adopted')
            refreshAfterAdoption(caller, replacing, currentOwner);
          throw unavailable(error);
        }
        throw currentOwner.signal.aborted ||
          daemonUnreachableReason(error) !== null
          ? error
          : markUnreachable(error, 'connection_lost');
      }
      if (readLiveSessionClient(entry) === null) {
        throw unavailable();
      }
      return { entry, handoverState };
    })();
    inFlightHandoverReattach = promise;
    void promise
      .catch(() => undefined)
      .finally(() => {
        if (inFlightHandoverReattach === promise) {
          inFlightHandoverReattach = null;
        }
      });
    return promise;
  }

  async function acquireSession(
    operation: string,
    signal: AbortSignal,
  ): Promise<C> {
    if (signal.aborted) {
      throw unavailable();
    }
    health.enableConsumer();
    let context: { authorityId: string; canonicalDataRoot: string };
    try {
      context = await awaitWithAbortSignal(options.filesContext(), signal);
    } catch (error) {
      if (signal.aborted) {
        throw unavailable();
      }
      throw markUnreachable(error, 'host_unavailable');
    }
    if (
      !(await awaitWithAbortSignal(
        options.sameDataRoot(context.canonicalDataRoot),
        signal,
      ))
    ) {
      throw unavailable();
    }
    if (signal.aborted) {
      throw unavailable();
    }
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: options.clientInstanceId,
      authorityId: context.authorityId,
      interfaceKind: 'desktop',
      grants: [...options.grants],
    };
    const currentOwner = owner;
    const joinActiveHandover = async (
      handoverPromise: Promise<RouteHandoverReattach<C>>,
      joinOptions: { readonly closeIfUnoffered?: boolean } = {},
    ): Promise<C> => {
      let shared: RouteHandoverReattach<C>;
      try {
        shared = await awaitWithAbortSignal(handoverPromise, signal);
      } catch (error) {
        if (signal.aborted && !currentOwner.signal.aborted) {
          notifyIfOfferedLate(
            handoverPromise,
            (lateResult) => lateResult.entry,
            operation,
            currentOwner,
          );
        }
        throw error;
      }
      const sharedClient = readLiveSessionClient(shared.entry);
      if (signal.aborted || sharedClient === null) {
        throw unavailable();
      }
      if (!sharedClient.manifest.has('operations', operation)) {
        if (joinOptions.closeIfUnoffered) {
          await shared.entry.close().catch(() => undefined);
        }
        if (
          shared.handoverState !== 'adopted' ||
          options.isAnotherBuild(sharedClient.identity)
        ) {
          throw unavailable();
        }
        throw options.notOffered();
      }
      recordOfferedSession(shared.entry, sharedClient);
      return sharedClient;
    };
    if (inFlightHandoverReattach !== null) {
      return joinActiveHandover(inFlightHandoverReattach);
    }
    let entry: ElectronDaemonSession<C>;
    const initialGet = options.connections().get(caller, owner.signal);
    activeInitialGets.add(initialGet);
    void initialGet
      .catch(() => undefined)
      .finally(() => {
        activeInitialGets.delete(initialGet);
      });
    try {
      entry = await awaitWithAbortSignal(initialGet, signal);
    } catch (error) {
      if (signal.aborted && !currentOwner.signal.aborted) {
        notifyIfOfferedLate(
          initialGet,
          (lateEntry) => lateEntry,
          operation,
          currentOwner,
        );
        throw unavailable();
      }
      if (signal.aborted || isTransientCancelled(error)) {
        throw unavailable();
      }
      throw owner.signal.aborted || daemonUnreachableReason(error) !== null
        ? error
        : markUnreachable(error, 'connection_lost');
    }
    if (signal.aborted) {
      throw unavailable();
    }
    if (inFlightHandoverReattach !== null) {
      return joinActiveHandover(inFlightHandoverReattach);
    }
    const client = readLiveSessionClient(entry);
    if (client === null) {
      if (inFlightHandoverReattach !== null) {
        return joinActiveHandover(inFlightHandoverReattach);
      }
      throw unavailable();
    }
    if (!client.manifest.has('operations', operation)) {
      const replacement = await joinActiveHandover(
        startOrJoinHandoverReattach(caller, entry),
        { closeIfUnoffered: true },
      );
      if (signal.aborted || replacement.signal.aborted) {
        throw unavailable();
      }
      return replacement;
    }
    if (signal.aborted || client.signal.aborted) {
      throw unavailable();
    }
    recordOfferedSession(entry, client);
    return client;
  }

  async function run<T>(
    operation: string,
    call: (
      session: C,
      callOptions: {
        readonly metadata: { readonly deadlineAt: string };
        readonly signal: AbortSignal;
      },
    ) => Promise<T>,
  ): Promise<T> {
    if (!options.selected() || health.isLatched()) {
      throw unavailable();
    }
    const acquireController = new AbortController();
    const unlinkAcquireOwner = linkOwnerAbort(acquireController);
    const acquireTimer = setTimeout(() => {
      acquireController.abort(unavailable());
    }, rpcTimeoutMs);
    acquireTimer.unref?.();
    let session: C;
    try {
      session = await acquireSession(operation, acquireController.signal);
      if (acquireController.signal.aborted) {
        throw unavailable();
      }
    } catch (error) {
      if (isTransientCancelled(error)) {
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        health.noteFallback(reason);
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      if (routeErrorPayload(error)?.kind === 'unavailable') {
        sawRetryableFailureSinceLeaseReady = true;
      }
      throw error;
    } finally {
      clearTimeout(acquireTimer);
      unlinkAcquireOwner();
    }
    const tracksOutcomeUnknown = outcomeUnknownOperations.has(operation);
    const replyGraceMs = tracksOutcomeUnknown ? defaultDeadlineReplyGraceMs : 0;
    const deadlineAtMs = Date.now() + rpcTimeoutMs;
    const localAbortAtMs = deadlineAtMs + replyGraceMs;
    const deadlineAt = new Date(deadlineAtMs).toISOString();
    const callController = new AbortController();
    let timedOut = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const unlinkCallOwner = linkOwnerAbort(callController);
    let rejectOnAbort: ((reason: unknown) => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    const onCallAbort = (): void => {
      rejectOnAbort?.(callController.signal.reason ?? unavailable());
    };
    if (callController.signal.aborted) {
      onCallAbort();
    } else {
      callController.signal.addEventListener('abort', onCallAbort, {
        once: true,
      });
    }
    const outcomeUnknownError = (cause?: unknown): CanopyOperationError =>
      new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'The outcome is unknown.',
          code: CANOPY_OUTCOME_UNKNOWN_CODE,
          retry: { kind: 'never' },
        },
        cause,
      );
    const scheduleDeadline = (): void => {
      const remaining = localAbortAtMs - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        callController.abort(
          tracksOutcomeUnknown ? outcomeUnknownError() : unavailable(),
        );
        return;
      }
      deadlineTimer = setTimeout(
        scheduleDeadline,
        Math.min(remaining + 1, 2_147_483_647),
      );
      deadlineTimer.unref?.();
    };
    scheduleDeadline();
    try {
      if (session.signal.aborted) {
        throw unavailable();
      }
      const rpcPromise = call(session, {
        metadata: { deadlineAt },
        signal: callController.signal,
      });
      void rpcPromise.catch(() => undefined);
      return await Promise.race([rpcPromise, abortPromise]);
    } catch (error) {
      const payload = routeErrorPayload(error);
      if (
        payload?.kind === 'unavailable' &&
        payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
      ) {
        throw new CanopyOperationError(payload, error);
      }
      if (
        tracksOutcomeUnknown &&
        !timedOut &&
        payload?.kind === 'deadline_exceeded'
      ) {
        if (!owner.signal.aborted) {
          await waitUntilClockAtLeast(deadlineAtMs);
        }
        throw new CanopyOperationError(
          {
            kind: 'deadline_exceeded',
            message: payload.message,
            retry: payload.retry,
          },
          error,
        );
      }
      if (timedOut || payload?.kind === 'deadline_exceeded') {
        if (!owner.signal.aborted) {
          await waitUntilClockAtLeast(deadlineAtMs);
        }
        if (tracksOutcomeUnknown) {
          throw outcomeUnknownError(error);
        }
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      if (!session.signal.aborted && isLeaseRefusal(error)) {
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      if (isTransientCancelled(error)) {
        if (tracksOutcomeUnknown) {
          throw outcomeUnknownError(error);
        }
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      const wrapped =
        session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      const reason = daemonUnreachableReason(wrapped);
      if (reason !== null) {
        health.noteFallback(reason);
        if (tracksOutcomeUnknown) {
          throw outcomeUnknownError(wrapped);
        }
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      if (isLeaseRefusal(wrapped)) {
        sawRetryableFailureSinceLeaseReady = true;
        throw unavailable();
      }
      if (wrapped instanceof CanopyClientError) {
        if (wrapped.payload.kind === 'unavailable') {
          sawRetryableFailureSinceLeaseReady = true;
        }
        throw new CanopyOperationError(wrapped.payload, wrapped);
      }
      throw wrapped;
    } finally {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
      }
      unlinkCallOwner();
      callController.signal.removeEventListener('abort', onCallAbort);
    }
  }

  return {
    run,
    ownerAdoptedGeneration: () => adoptedGeneration,
    onOwnerAdopted(listener: () => void): () => void {
      adoptedListeners.add(listener);
      ensureLeaseActiveListener();
      return () => {
        adoptedListeners.delete(listener);
        if (adoptedListeners.size === 0 && latestOfferedSession === null) {
          stopLeaseActiveListener?.();
          stopLeaseActiveListener = null;
        }
      };
    },
    setHandoverBoundMsForTests(ms: number): void {
      handoverBoundMs = ms;
    },
    setRpcTimeoutMsForTests(ms: number): void {
      rpcTimeoutMs = ms;
    },
    resetForTests(): void {
      handoverBoundMs = defaultHandoverBoundMs;
      rpcTimeoutMs = defaultRpcTimeoutMs;
      stopLeaseActiveListener?.();
      stopLeaseActiveListener = null;
      latestOfferedSession = null;
      latestOfferedClient = null;
      latestOfferedLeaseId = null;
      sawRetryableFailureSinceLeaseReady = false;
      adoptedListeners.clear();
      inFlightHandoverReattach = null;
      deferredRefresh = null;
      activeInitialGets.clear();
      owner.abort();
      owner = new AbortController();
    },
  };
}
