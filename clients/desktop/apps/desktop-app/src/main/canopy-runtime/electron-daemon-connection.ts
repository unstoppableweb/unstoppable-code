import { randomUUID } from 'node:crypto';
import {
  canopyDaemonRefusal,
  canopyPathSharedWithAnotherAccount,
} from '@canopy/core-client/node';
import {
  CanopyClientError,
  createCanopyAuthorityRegistry,
  createCanopyClientLease,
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
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { electronMainClientLane } from './electron-daemon-client-ids';
import { createLeaseCallWatch } from './lease-call-watch';
import { noteSecurityPolicyBlock } from './security-policy-block';

type Connection = CanopyLeaseClient & CanopyAuthorityConnection;

/**
 * Whether the daemon could be reached, as the service observes it. A typed
 * refusal from a connected daemon is none of these.
 */
export type ElectronDaemonReachability =
  /** An attach (setup or lease reconnect) resolved with a usable client. */
  | { readonly kind: 'reached' }
  /**
   * A connected client dropped while its session was live or still in setup.
   * That session reports the restart's outcome: a reach,
   * `reconnect_failed` or a kept diagnosis such as `data_folder_shared`, or
   * `abandoned`.
   */
  | { readonly kind: 'lost' }
  /**
   * The last session restarting after a `lost` closed before reporting its
   * outcome, e.g. its owner closed or replaced it. Nothing proves either way.
   */
  | { readonly kind: 'abandoned' }
  | {
      readonly kind: 'unreachable';
      readonly reason: BackgroundServiceUnreachableReason;
      /** Timeout evidence when the status reason is reconnect_failed. */
      readonly reconnectTimedOut?: true;
    };

export interface ElectronDaemonSession<C extends Connection> {
  /** Session lifetime, independent of the clients replaced during lease recovery. */
  readonly signal: AbortSignal;
  readonly client: C;
  readonly lease: Pick<CanopyClientLease<C>, 'state' | 'lease' | 'register'>;
  close(): Promise<void>;
}
/**
 * A hard hold no session signal can lift (CAN-9912): W5 recovery, a required
 * app restart, or quit.
 */
export type ElectronDaemonHold =
  | 'none'
  | 'recovery'
  | 'restart_required'
  | 'stopped';

/** The caller's current session, judged and handed over in one step. */
export interface ElectronDaemonAcquired<C extends Connection> {
  readonly session: ElectronDaemonSession<C>;
  /** Per caller key; a replacement session has a higher one. */
  readonly generation: number;
  /** Records a failure a read saw on this generation; a no-op once replaced. */
  readonly fail: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface ElectronDaemonConnectionService<C extends Connection> {
  /** Caller and owner lifetime are resolved by trusted main, never renderer payloads. */
  get(
    caller: CanopyCallerDescriptor,
    owner: AbortSignal,
    options?: ElectronDaemonGetOptions<C>,
  ): Promise<ElectronDaemonSession<C>>;
  /**
   * Like `get`, but refuses ({@link isElectronDaemonRefusal}) without
   * attaching during any hold, while this caller's own last attach failed
   * since the last reach or Try again, or while its lease reconnects. A hold
   * that starts during the attach still refuses.
   */
  acquire(
    caller: CanopyCallerDescriptor,
    owner: AbortSignal,
  ): Promise<ElectronDaemonAcquired<C>>;
  /**
   * Waits until no route has a call in flight on a shared session, or its
   * owner ends: the session a busy refusal from `get` names, else a route
   * handle's. Checked and registered in one step, so a session already idle
   * resolves at once. True unless the owner ended first; false at once for
   * anything else, so a caller retries only after a busy refusal.
   */
  idle?(session: object, owner: AbortSignal): Promise<boolean>;
  dispose(): Promise<void>;
}

/**
 * Where a session setup was when it timed out: resolving the authority,
 * attaching (discovery, launch, connection and handshake), verifying a
 * connected daemon (the attach's own checks after the handshake, which in a
 * flip build also stop the in-process W5 host), or acquiring the first lease.
 */
export type ElectronDaemonSetupPhase =
  | 'authority'
  | 'attach'
  | 'verify'
  | 'lease';

export interface ElectronDaemonConnectionOptions<C extends Connection> {
  readonly enabled: boolean;
  readonly authorityId: string | ((signal: AbortSignal) => Promise<string>);
  /**
   * `connected`: the attach holds a handshaken client and now waits on the
   * daemon's answers to its own checks. Optional to call.
   */
  readonly attach: (
    signal: AbortSignal,
    connected: (client?: C) => void,
    /**
     * Each socket the attach opens, as soon as it is authenticated: counted
     * against the budget until it physically closes, even when the attach
     * then fails and never hands back a client (CAN-10106).
     */
    opened?: (connection: ElectronDaemonTransport) => void,
    /**
     * Awaited before every dial, launcher retries included: settles once
     * each socket this session opened before has physically closed, so one
     * session never holds two daemon slots. Rejects when `signal` (the
     * attempt's own) or the session ends first.
     */
    beforeDial?: (signal: AbortSignal) => Promise<void>,
    /**
     * Called when the attach spawned a daemon. A setup's timer restarts from
     * here, so pre-spawn work never eats the daemon's startup (CAN-9855).
     */
    spawned?: () => void,
  ) => Promise<C>;
  /**
   * Setup budget, restarted once when the attach spawns a daemon; a setup
   * never runs past twice this. Defaults to 30000 ms.
   */
  readonly setupTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  /**
   * Observes each session a `get` resolves, new or reused. Observers ride the
   * session; they never open one (W5e's commit event subscriber).
   */
  readonly onSession?: (
    session: ElectronDaemonSession<C>,
    caller: CanopyCallerDescriptor,
  ) => void;
  /** Observes reachability across every caller's session. Never throws into a read. */
  readonly onReachability?: (event: ElectronDaemonReachability) => void;
  /**
   * Each time a session's lease is active on its adopted client, after an
   * acquire or a reconnect; a reach comes earlier, before the lease adopts the
   * client. Never throws into a read.
   */
  readonly onLeaseActive?: () => void;
  /**
   * Observes the failure behind each unreachable setup, once per attempt;
   * restart refusals and cancellations stay silent. Never throws into a read.
   */
  readonly onSetupFailure?: (
    error: unknown,
    reason: BackgroundServiceUnreachableReason,
    timeoutPhase?: ElectronDaemonSetupPhase,
  ) => void;
  /**
   * An attach rejection inside a restart the app runs itself: left untagged,
   * so it shows nothing (q-13). Not consulted once the lifetime aborted.
   */
  readonly isRestartRefusal?: (error: unknown) => boolean;
  /**
   * The current hard hold. `acquire` refuses during any; during W5 recovery
   * every session's client refuses each new call until it is disposed.
   */
  readonly hold?: () => ElectronDaemonHold;
  /** Aborts when W5 recovery begins; every attach runs under it. */
  readonly recovery?: AbortSignal;
  /** Moves on each Try again, so `acquire` re-probes a backed-off caller. */
  readonly retrySequence?: () => number;
  /**
   * The lease's label and presence; defaults to an interactive `Desktop`
   * lease. The daemon owner session's is `Workflow host steps` (CAN-5771 D10).
   */
  readonly lease?: {
    readonly label: string;
    readonly interactive: boolean;
    readonly foreground: boolean;
  };
  /** Sessions held at once across every caller ({@link ELECTRON_DAEMON_MAX_SESSIONS}). */
  readonly maxSessions?: number;
  /** How long an idle window or relay session stays open after its last use. */
  readonly idleSessionMs?: number;
}
/** A daemon socket as the budget follows it: open until `transportClosed`. */
export interface ElectronDaemonTransport {
  /** Resolves on the socket's close event, where the binding reports one. */
  readonly transportClosed?: Promise<void>;
  /** Aborts when the connection ends locally. */
  readonly signal: AbortSignal;
}
export interface ElectronDaemonGetOptions<C extends Connection = Connection> {
  /** Check a dedicated caller's required capabilities before leasing, including on reconnect. */
  readonly acceptClient?: (client: C) => boolean;
  /**
   * Attempt again even within a failed setup's 1 s reuse window (an explicit
   * Try again). A live or pending session is still reused.
   */
  readonly reprobe?: boolean;
  /**
   * Sessions (or route handles on one) whose handshake predates a verified
   * owner credential adoption. A cached session that is still one of them is
   * replaced by a fresh handshake, at most once: a session a replacing get
   * opened is reused, and one another route has a call in flight on refuses
   * as cancelled (retry later) instead of being torn down under it.
   */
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
/**
 * An outbound call rejected by the session proxy before `Reflect.apply`
 * (closed lifetime or W5 recovery hold): nothing was forwarded on the wire.
 */
const preForwardRefusals = new WeakSet<object>();
/** A `get` refused because another route's call was in flight: its session. */
const busyRefusals = new WeakMap<object, object>();

/**
 * The service declined to attach or send: a hold, or the caller's own
 * backoff or reconnect. Untagged, so nothing falls back in process.
 */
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

/**
 * True only when the session proxy rejected an outbound call locally before
 * `Reflect.apply` (nothing was forwarded to the daemon).
 */
export function isElectronDaemonPreForwardRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preForwardRefusals.has(error)
  );
}

/**
 * Fresh per-call refusal for an outbound call stopped by the session proxy
 * before `Reflect.apply`, preserving payload and tags without aliasing a
 * shared `stop()` reason that an in-flight call could throw after forwarding.
 */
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

/** Failures a new attempt would only repeat; a lost session is not one. */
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

/**
 * Typed diagnoses a later failure can't disprove: a reconnect or restart
 * failure keeps them, and only reaching the service clears them.
 */
export const DIAGNOSED_UNREACHABLE_REASONS: ReadonlySet<BackgroundServiceUnreachableReason> =
  new Set<BackgroundServiceUnreachableReason>([
    'endpoint_repair_required',
    'data_folder_shared',
    // Only IT can lift it; a Try again after they do proves it.
    'security_policy_blocked',
    'data_folder_mismatch',
  ]);

/**
 * Why a `get` failure means the daemon couldn't be reached, or `null` for a
 * refusal or cancellation. The failure keeps its identity.
 */
export function daemonUnreachableReason(
  error: unknown,
): BackgroundServiceUnreachableReason | null {
  return typeof error === 'object' && error !== null
    ? (unreachable.get(error) ?? null)
    : null;
}

/**
 * The daemon refused before any cloud call because its provisioned cloud
 * account is not the one main expected (`*.accountMismatch`, CAN-9911); the
 * call is safe to run in process under main's own credential.
 */
export function isDaemonCloudAccountMismatch(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.kind === 'failed_precondition' &&
    (error.payload.code?.endsWith('.accountMismatch') ?? false)
  );
}

/**
 * Tags a failure as an unreachable daemon; only connect, setup and host
 * stages tag. The first reason wins: a reconnect failure surfaced by acquire
 * keeps its own.
 */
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

/**
 * Any attach rejection (spawn, exit before ready, data root preparation)
 * means no session could exist, so the daemon is unreachable; `cancelled` is
 * not. Callers skip this once the session's lifetime is aborted: that
 * rejection is the owner closing, never the daemon.
 *
 * A handshake `unauthenticated` and an incompatible protocol
 * (`failed_precondition`) also map to `start_failed`, by decision, even
 * though a live daemon answered: no session results, so nothing can serve.
 */
function attachFailureReason(
  error: unknown,
): BackgroundServiceUnreachableReason | null {
  if (error instanceof CanopyClientError && error.payload.kind === 'cancelled')
    return null;
  const refusal = canopyDaemonRefusal(error);
  if (refusal === 'endpoint_repair_required') return 'endpoint_repair_required';
  if (refusal === 'data_folder_mismatch') return 'data_folder_mismatch';
  if (canopyPathSharedWithAnotherAccount(error)) return 'data_folder_shared';
  // Not a pure check: a block keeps its evidence for Copy details for IT and
  // tells listeners, which note its confidence and start the tool probe
  // before this failure's `unreachable` event. After the shared-folder check,
  // whose repair comes first.
  if (noteSecurityPolicyBlock(error)) return 'security_policy_blocked';
  if (!(error instanceof CanopyClientError)) return 'start_failed';
  return error.payload.kind === 'deadline_exceeded'
    ? 'connect_timeout'
    : 'start_failed';
}

/** Sessions a window keeps open at once, one per grant set its routes ask with. */
const SESSIONS_PER_CLIENT = 4;

/** Client and connection calls that send to the daemon. */
const OUTBOUND_CALLS: ReadonlySet<string | symbol> = new Set([
  'query',
  'instruction',
  'openStream',
  'send',
  'openChannel',
]);

const keyOf = (caller: CanopyCallerDescriptor): string =>
  `${caller.clientInstanceId}\0${stableStringify(caller)}`;

/** Both shared sessions carry main's one peer id; the lane keeps them apart. */
const keyFor = (
  caller: CanopyCallerDescriptor,
  lane?: ElectronMainSharedLane,
): string => (lane ? `${keyOf(caller)}\0${lane}` : keyOf(caller));

/**
 * CAN-10106: sessions (each one socket and one lease) this process holds at
 * once, pending and closing included. The daemon closes a control client
 * past its live-client cap before the handshake; this stays a third of it,
 * leaving room for the owner session, recovery probes, CLI and workers.
 */
export const ELECTRON_DAEMON_MAX_SESSIONS = 32;

/** An idle window or relay session closes after this long unused. */
const IDLE_SESSION_MS = 60_000;

/** The shared sessions' principal: one key per lane whatever a route names. */
const SHARED_PRINCIPAL_ID = 'local-desktop-user';

/**
 * Settles once a client's socket has physically closed, which is when the
 * daemon frees its live-client slot: the transport's own close where the
 * binding reports one, else the client's end.
 */
/** The promise that settles when a socket physically closes, if it has one. */
const transportClosedOf = (source: object): Promise<void> | undefined => {
  const own: unknown = Reflect.get(source, 'transportClosed');
  if (own instanceof Promise) return own;
  const connection: unknown = Reflect.get(source, 'connection');
  if (typeof connection !== 'object' || connection === null) return undefined;
  const nested: unknown = Reflect.get(connection, 'transportClosed');
  return nested instanceof Promise ? nested : undefined;
};

/**
 * Settles once a socket has physically closed, which is when the daemon
 * frees its live-client slot: the transport's own close where the binding
 * reports one, else the connection's end.
 */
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

/** An abort reason as a thrown value: an Error stays one, else a cancellation. */
const toError = (reason: unknown): Error =>
  reason instanceof Error
    ? reason
    : failure('cancelled', 'Desktop daemon dial was cancelled.');

const isClosable = (value: unknown): value is { close(): void } =>
  typeof value === 'object' &&
  value !== null &&
  'close' in value &&
  typeof value.close === 'function';

/** Calls whose last argument takes a route's signal and frame listener. */
const ROUTED_OPTIONS: ReadonlySet<string | symbol> = new Set([
  'query',
  'instruction',
  'openStream',
]);

/** A session handed out this recently is closed to make room only last. */
const HANDOFF_GRACE_MS = 1_000;

/** Read-only key a route handle's client answers with the client it wraps. */
const ROUTE_CLIENT_SOURCE = Symbol('electron-daemon-route-client-source');

/**
 * The connection client behind a shared route's fenced client (CAN-10106):
 * the one it was fenced from, never the session's current one, so a handle
 * from a replaced connection stays stale. Any other client is its own.
 */
export function routeClientSource<T extends object>(client: T): T {
  return (Reflect.get(client, ROUTE_CLIENT_SOURCE) as T | undefined) ?? client;
}

/** The two shared sessions every reviewed Electron main route rides. */
export type ElectronMainSharedLane = 'shared' | 'shared-events';

/**
 * Where a caller's session lives: its own, or one of the service's shared
 * sessions with the requesting route's own owner and id kept beside it.
 */
interface Routed {
  readonly caller: CanopyCallerDescriptor;
  readonly owner: AbortSignal;
  readonly lane?: ElectronMainSharedLane;
  readonly route?: { readonly id: string; readonly owner: AbortSignal };
}

/**
 * Whether the budget may close an idle session of this caller to make room:
 * not a shared or pinned one, nor one main keeps per process.
 */
const isEvictable = (clientInstanceId: string): boolean => {
  const lane = electronMainClientLane(clientInstanceId);
  return lane === null || lane === 'dedicated';
};

/**
 * Whether an unused session of this caller closes once idle: windows,
 * relays and other callers that are not Electron main's. A dedicated main
 * id may hold a read cursor a window still pages, so only the budget does.
 */
const isIdleEvictable = (clientInstanceId: string): boolean =>
  (!clientInstanceId.startsWith('electron-main:') ||
    clientInstanceId.endsWith('-relay')) &&
  electronMainClientLane(clientInstanceId) !== 'pinned';

/** One connection/lease per trusted caller lifetime, shared by its migrated consumers. */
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
    generation: number;
    /** Whether this session's lease is active on an open adopted client. */
    live: () => boolean;
    fail: (reason: BackgroundServiceUnreachableReason) => void;
    clientInstanceId: string;
    /** One of the shared sessions: never closed for the budget or idleness. */
    shared: boolean;
    /**
     * Settles once this session's cleanup really ends and its sockets are
     * closed, even after `close()` gave up waiting on it.
     */
    drained: () => Promise<void>;
    activity: Activity;
    /** The session once its setup settled. */
    session?: ElectronDaemonSession<C>;
  };
  /** What the budget and idle sweep read: they close only an idle session. */
  type Activity = {
    lastUsed: number;
    /** Unary calls awaiting their answer. */
    inflight: number;
    /** Streams and channels opened and not yet closed by their holder. */
    streams: number;
    /** Lease registrations not yet removed. */
    registrations: number;
    /** Issued a window ticket, whose socket closes with this lease: never idle. */
    ticketed: boolean;
    /** Setup settled; a pending session is never idle. */
    settled: boolean;
  };
  const entries = new Map<string, Entry>();
  const maxSessions = options.maxSessions ?? ELECTRON_DAEMON_MAX_SESSIONS;
  const idleSessionMs = options.idleSessionMs ?? IDLE_SESSION_MS;
  /**
   * Sessions out of `entries` whose cleanup has not ended: their sockets may
   * still be open, so they count against the budget until it does.
   */
  const drains = new Set<Promise<void>>();
  const retired = new WeakMap<Entry, Promise<void>>();
  /**
   * Callers waiting for budget room. A drain that ends, or disposal, wakes
   * them all to recheck, so a waiter holds no listener on any signal and no
   * reaction on any drain, however many wait or however long one stalls
   * (CAN-10106).
   */
  const roomWaiters = new Set<() => void>();
  const wakeRoomWaiters = (): void => {
    const woken = Array.from(roomWaiters);
    roomWaiters.clear();
    for (const wake of woken) wake();
  };
  /** Counts a closing session until it drains; once per session. */
  const retire = (entry: Entry): Promise<void> => {
    const known = retired.get(entry);
    if (known) return known;
    const drained = entry.drained().then(ignore, ignore);
    retired.set(entry, drained);
    drains.add(drained);
    void drained.finally(() => {
      drains.delete(drained);
      wakeRoomWaiters();
    });
    return drained;
  };
  let sweeper: ReturnType<typeof setInterval> | undefined;
  /**
   * Main's own client instance id on both shared sessions, unique to this
   * process: leases are keyed by lease and connection, so both may hold it,
   * and event acks and host responses match across the two.
   */
  const peerId = `electron-main:peer:${randomUUID()}`;
  /** The shared sessions live until disposal, not any one route's owner. */
  const sharedOwner = new AbortController();
  /**
   * Settles once any closing session drains or on disposal, so a caller
   * waiting for budget room rechecks, even when disposal came first.
   */
  const untilRoom = (): Promise<void> =>
    // An evicted session's close may already have disposed the service.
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
      if (idle(entry) && now - entry.activity.lastUsed >= idleSessionMs) {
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
    sweeper = setInterval(
      sweep,
      Math.max(10, Math.min(idleSessionMs / 2, 15_000)),
    );
    sweeper.unref?.();
  };
  /**
   * The least recently used idle session the budget may close, failed ones
   * first; one handed out within the grace (its holder may not have sent its
   * call yet) only when no other is idle.
   */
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
      if (
        entry.shared ||
        retired.has(entry) ||
        !isEvictable(entry.clientInstanceId) ||
        !idle(entry)
      )
        continue;
      if (!best || rank(entry) < rank(best[1])) best = candidate;
    }
    return best;
  };
  /**
   * Sessions holding a socket: each active one, and each closing one once,
   * whether it still sits in `entries` or not.
   */
  const occupied = (): number => {
    let count = drains.size;
    for (const entry of entries.values()) if (!retired.has(entry)) count += 1;
    return count;
  };
  const admissions = new Map<string, Promise<unknown>>();
  /** The newest generation per caller key; it outlives a retired entry. */
  const generations = new Map<string, number>();
  /** A caller key's own latching failure, with the sequences it saw. */
  const backoffs = new Map<string, { reaches: number; tries: number }>();
  /** Every attach that resolved with a usable client, on any session. */
  let reaches = 0;
  const tries = (): number => options.retrySequence?.() ?? 0;
  const hold = (): ElectronDaemonHold => options.hold?.() ?? 'none';
  let disposed = false;
  let disposing: Promise<void> | undefined;
  /** Open sessions between their `lost` and reporting the restart's outcome. */
  let restarts = 0;
  const observe = (event: ElectronDaemonReachability): void => {
    if (disposed) return;
    try {
      options.onReachability?.(event);
    } catch {
      // An observer never fails the session's consumer.
    }
  };
  async function get(
    raw: CanopyCallerDescriptor,
    owner: AbortSignal,
    {
      reprobe = false,
      replacing = [],
      acceptClient,
    }: ElectronDaemonGetOptions<C> = {},
    /** `acquire`: a hold set by now refuses before any attach starts. */
    refuseHeld = false,
    /** The shared session this caller (main's peer id) opens, if any. */
    lane?: ElectronMainSharedLane,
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
    // Keyed by the whole caller, so a window's Files and Git-read sessions
    // coexist instead of closing each other.
    const key = keyFor(caller, lane);
    const existing = entries.get(key);
    // W5 recovery owns the data root: a cached unreachable failure must not
    // send a routed caller to its in-process path meanwhile (CAN-9912).
    if (existing?.failedAt !== undefined && hold() === 'recovery')
      throw electronDaemonRefusal();
    // A session the caller names stale (a pre-adoption handshake, even on a
    // shared socket) is replaced, never handed back. One a replacing get
    // opened already carries the adopted proof, so it is never replaced again.
    const cached = existing?.session;
    const stale =
      cached !== undefined &&
      !refreshed.has(cached) &&
      replacing.some((named) => (sources.get(named) ?? named) === cached);
    // Replacing would cancel another route's call on the shared socket.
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
        : !reprobe && performance.now() - existing.failedAt < 1_000)
    ) {
      existing.activity.lastUsed = performance.now();
      return existing.pending;
    }
    if (existing) {
      // A cleanup that timed out still frees the key for a new session.
      // Counted from the start of its close, never freed before it drains.
      const closing = existing.close().catch(ignore);
      void retire(existing);
      await closing;
      if (entries.get(key) === existing) entries.delete(key);
    }
    // The shared sessions are never another session's siblings.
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
    // CAN-10106: one budget across every caller, closing sessions included.
    // Only an idle session the budget may close makes room; with none, this
    // caller is refused rather than the daemon dropping a socket unanswered.
    // A closed session counts until its cleanup really ends, so a stalled
    // release never lets a replacement past the budget.
    // Disposal or the owner's abort ends the loop before any eviction; the
    // check below then refuses as cancelled.
    // A caller closes one session at a time: while its victim still drains,
    // another session's drain wakes it only to recheck, never to evict more.
    let evicting: Promise<void> | undefined;
    while (!disposed && !owner.aborted && occupied() >= maxSessions) {
      const victim =
        evicting && drains.has(evicting) ? undefined : evictionCandidate();
      if (victim) {
        entries.delete(victim[0]);
        void victim[1].close().catch(ignore);
        evicting = retire(victim[1]);
        await untilRoom();
      } else if (drains.size > 0) await untilRoom();
      else throw electronDaemonRefusal();
    }
    if (disposed || owner.aborted)
      throw failure('cancelled', 'Desktop connection owner is closed.');
    const generation = (generations.get(key) ?? 0) + 1;
    generations.set(key, generation);
    /** This session's own latching failure backs its key off. */
    const backOff = (reason: BackgroundServiceUnreachableReason): void => {
      if (
        entries.get(key)?.generation === generation &&
        LATCHING_UNREACHABLE_REASONS.has(reason)
      )
        backoffs.set(key, { reaches, tries: tries() });
    };
    const lifetime = new AbortController();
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
    /**
     * Every socket this session opened whose physical close is pending, with
     * the signal that says it has ended locally.
     */
    const transports = new Map<Promise<void>, AbortSignal>();
    /** By the socket's own close promise, so a client and its connection count once. */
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

    // Unlike the session fence, the lease needs the socket's own signal:
    // release drains outstanding writes after the session lifetime ends.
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
        // Check every attempt, including delivery retries and reconnects.
        // Quit saves and non-latch callers still need renewals until disposal.
        if (hold() === 'recovery') {
          // A refused first attempt also leaves an unresolved intent. Only
          // replay keys the daemon could already own, and only during cleanup.
          const cleanup =
            releasing &&
            (name === 'core.client.lease.release' ||
              (typeof acquireKey === 'string' &&
                sentAcquireKeys.has(acquireKey)));
          if (!cleanup) return Promise.reject(electronDaemonRefusal());
        } else if (typeof acquireKey === 'string' && !connected.signal.aborted)
          // A closed socket writes nothing, so the daemon cannot own that key.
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
    // A setup that runs out under a hold that refuses it is that refusal,
    // never a failed attach to report.
    const setupBudgetMs = options.setupTimeoutMs ?? 30_000;
    let setupSettled = false;
    let setupRestarted = false;
    const expireSetup = (): void => {
      // Capture before abort listeners can settle the pending setup step.
      timedOutDuring = setupPhase;
      lifetime.abort(
        held()
          ? electronDaemonRefusal()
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
    // CAN-9855: the setup's own attach spawned a daemon. Restarted once, and
    // only before it expired, so a setup never runs past twice its budget; a
    // lease's later replacement attach changes nothing here.
    const spawned = (): void => {
      if (setupSettled || setupRestarted || lifetime.signal.aborted) return;
      setupRestarted = true;
      clearTimeout(setupTimer);
      setupTimer = setTimeout(expireSetup, setupBudgetMs);
    };
    // Set by this session's `lost` until it reports the restart's outcome:
    // health hides that restart until then, even before setup finished.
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
          // release stops active delivery synchronously before bounded cleanup.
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
          // Still counted against the budget until its sockets are gone.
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
      // Drained once cleanup ends and every socket it attached has closed.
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
    // W5 recovery refuses every attach; any hold refuses `acquire`'s own
    // until its session is established, a lease replacement included.
    const held = (): boolean =>
      hold() === 'recovery' ||
      (refuseHeld && !established && hold() !== 'none');
    const connect = async (): Promise<C> => {
      if (lifetime.signal.aborted) throw stop();
      if (held()) throw electronDaemonRefusal();
      let client: C;
      try {
        // Recovery aborts the attach itself: discovery, dial, capability reads.
        client = await options.attach(
          options.recovery
            ? AbortSignal.any([lifetime.signal, options.recovery])
            : lifetime.signal,
          (attached?: C) => {
            // Its socket counts from the handshake on, even if the attach's
            // own checks then fail and close it.
            if (attached) trackTransport(attached);
            // Only the setup's own attach advances the phase, not the
            // lease's replacement attach while the first lease is pending.
            if (setupPhase === 'attach') setupPhase = 'verify';
          },
          // Every socket from authentication on, initialize failures included.
          (connection) => trackTransport(connection),
          (attempt) => previousTransportsClosed(attempt),
          spawned,
        );
      } catch (error) {
        if (lifetime.signal.aborted) throw error;
        // Under a hold that refuses this attach, its failure (a discovery or
        // dial deadline included) is that refusal, not an unreachable daemon.
        if (held()) throw electronDaemonRefusal();
        const reason = options.isRestartRefusal?.(error)
          ? null
          : attachFailureReason(error);
        throw reason ? markUnreachable(error, reason) : error;
      }
      clients.add(client);
      // Counted until its socket is gone, even after it leaves `clients`.
      trackTransport(client);
      client.signal.addEventListener('abort', () => clients.delete(client), {
        once: true,
      });
      if (client.signal.aborted) clients.delete(client);
      const refused = lifetime.signal.aborted
        ? failure('cancelled', 'Desktop daemon authority is unavailable.')
        : held()
          ? electronDaemonRefusal()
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
        throw electronDaemonRefusal();
      }
      // Listened only after the checks: closing a rejected client is no loss,
      // nor is the lease closing a replacement it never adopted.
      client.signal.addEventListener(
        'abort',
        () => {
          if (
            !lifetime.signal.aborted &&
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
        observe({ kind: 'reached' });
      }
      return client;
    };
    /**
     * Settles once every socket this session opened so far has physically
     * closed. Called only before a dial, when none of them can still serve
     * (setup has none; a reconnect or retry follows a lost or refused one),
     * whichever of the client's or connection's signals ended first.
     */
    const previousTransportsClosed = (attempt?: AbortSignal): Promise<void> => {
      const open = Array.from(transports.keys());
      if (open.length === 0) return Promise.resolve();
      const signals = attempt ? [lifetime.signal, attempt] : [lifetime.signal];
      const reason = (): Error =>
        lifetime.signal.aborted ? stop() : toError(attempt?.reason ?? stop());
      if (signals.some((signal) => signal.aborted))
        return Promise.reject(reason());
      // Whichever settles first removes the abort listeners, so repeated
      // recovery never piles completed waiters onto the session's signal.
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
              // W5 recovery owns the data root: no new outbound call on any
              // session. A send is rejected like any failed one, never
              // thrown, after close too; other methods throw once closed.
              const outbound = OUTBOUND_CALLS.has(key);
              activity.lastUsed = performance.now();
              const streams = key === 'openStream' || key === 'openChannel';
              const refused = lifetime.signal.aborted
                ? stop()
                : outbound && hold() === 'recovery'
                  ? electronDaemonRefusal()
                  : undefined;
              if (refused) {
                if (outbound)
                  return Promise.reject(markPreForwardRefusal(refused));
                throw refused;
              }
              // A window ticket's socket closes with its issuer's lease.
              if (
                key === 'instruction' &&
                args[0] === 'core.client.window.issue'
              )
                activity.ticketed = true;
              const result: unknown = Reflect.apply(value, target, args);
              if (!(result instanceof Promise)) return result;
              if (streams) {
                // Busy until its holder closes it; one that ends without a
                // close keeps the session busy, never evicted under it.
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
                  // A reply the client refused against its result schema is a
                  // defect the daemon did send, never an outage (CAN-9909).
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
      // A hold that began after the attach's own check (during its reached
      // notification, or before this continuation) sends no lease at all.
      // The refusal ends the session: `pending` closes its client.
      if (held()) {
        lifetime.abort(electronDaemonRefusal());
        throw stop();
      }
      let guardedClient = fence(client);
      // A replacement can reach the daemon before its lease is active.
      // Keep that interval separate from renewal on an already leased socket.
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
          // Counted once the lease adopts the client: a late attach the
          // lease discards lifts no backoff.
          reaches += 1;
          if (!disposed) options.onLeaseActive?.();
        },
        onError: (error) => {
          if (lifetime.signal.aborted) return;
          // A replacement attach the lease retries with backoff ("Core exited
          // before it was ready."): still restarting, so nothing to show
          // (Mike, q-13 GA3-1). Giving up fails the lease, reported below.
          if (ownedLease.state === 'reconnecting') return;
          // Setup failures surface through `pending`; this sees later ones.
          if (!established || ownedLease.state !== 'failed') return;
          established = false;
          // The lease delivery deadline is untagged and can expire on a
          // still-open replacement. Typed refusals and holds stay refusals.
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
            const reconnectTimedOut =
              reason === 'reconnect_failed' && replacementTimedOut;
            observe({
              kind: 'unreachable',
              reason,
              ...(reconnectTimedOut && { reconnectTimedOut }),
            });
          }
          // CAN-10132: a lease lost while its socket stays open (a stalled
          // daemon never answered the renew) retires the session now, so
          // held calls fail instead of waiting on a lease the daemon will
          // refuse, and cached holders see the signal abort and reconnect.
          // The lifetime aborts before the sockets close, so their closing
          // reports no `lost`. Nothing here replays a call.
          if (isElectronDaemonRefusal(error)) return;
          if (hold() !== 'recovery')
            leaseCalls.logLost(error, !ownedLease.client.signal.aborted);
          lifetime.abort(
            hold() === 'recovery'
              ? electronDaemonRefusal()
              : markUnreachable(
                  failure(
                    'unavailable',
                    "The background service didn't renew this connection's lease.",
                  ),
                  'connection_lost',
                ),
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
        // A refused replacement stays a refusal, not a lost connection.
        if (!settled && ownedLease.client.signal.aborted)
          throw markUnreachable(error, 'connection_lost');
        // CAN-10106: the first lease's own delivery deadline can run out
        // before the setup's, on a socket that stays open. It is the same
        // stall as a setup timeout, unless a hold refuses this session;
        // closing the session releases whatever the daemon may have granted.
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
      // A hold that began while the first lease request was pending: the
      // lease the daemon granted is released with the session, never renewed.
      if (held()) {
        lifetime.abort(electronDaemonRefusal());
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
            // Down while the lease replaces it: as unreachable as a failed attach.
            throw ownedLease.client.signal.aborted
              ? markUnreachable(error, 'connection_lost')
              : error;
          }
          return guardedClient;
        },
        lease: {
          // Callbacks send on the fenced client, like every other call.
          register: (key, issue) => {
            activity.registrations += 1;
            const remove = ownedLease.register(key, (held, client) =>
              issue(held, fence(unwrap(client))),
            );
            let registered = true;
            return (): void => {
              if (registered) {
                registered = false;
                activity.registrations -= 1;
                activity.lastUsed = performance.now();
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
      // The lease's own state: a reconnect, or a re-acquire after an
      // eviction on the same client, is not live.
      live: () =>
        !lifetime.signal.aborted &&
        lease?.state === 'active' &&
        !lease.client.signal.aborted,
      fail: backOff,
      clientInstanceId: caller.clientInstanceId,
      shared: lane !== undefined,
      // A session counted as draining is closing, whoever retired it.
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
        if (replacing.length > 0) refreshed.add(session);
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
      const reason = daemonUnreachableReason(error);
      if (reason) {
        // Lost mid-setup, its restart failed: reported like an established
        // lease giving up, since health shows nothing else while it restarts.
        const shown =
          restarting && !DIAGNOSED_UNREACHABLE_REASONS.has(reason)
            ? 'reconnect_failed'
            : reason;
        setRestarting(false);
        backOff(shown);
        observe({ kind: 'unreachable', reason: shown });
        try {
          options.onSetupFailure?.(
            error,
            reason,
            reason === 'connect_timeout'
              ? (timedOutDuring ?? setupPhase)
              : undefined,
          );
        } catch {
          // An observer never fails the session's consumer.
        }
      }
      // Release before allowing a later attempt. The service never retries a
      // failed setup itself; health owns any automatic retry (CAN-10106).
      await close().catch(() => undefined);
    });
    return pending;
  }
  /** Serialized per client instance: no other caller's `get` runs between. */
  function admit<T>(
    caller: CanopyCallerDescriptor,
    run: () => Promise<T>,
    /** Each shared session admits on its own, so one stalled setup never blocks the other. */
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
    } catch {
      // An observer never fails the session's consumer.
    }
    return resolved;
  }
  /**
   * A reviewed Electron main route rides one of the shared sessions under
   * main's peer id; every other caller keeps its own (CAN-10106).
   */
  function route(raw: CanopyCallerDescriptor, owner: AbortSignal): Routed {
    const parsed = CanopyCallerDescriptorSchema.safeParse(raw);
    if (!parsed.success || parsed.data.interfaceKind !== 'desktop')
      return { caller: raw, owner };
    const lane = electronMainClientLane(parsed.data.clientInstanceId);
    if (lane !== 'shared' && lane !== 'shared-events')
      return { caller: raw, owner };
    return {
      // The daemon assigns this peer's grants per connection; the
      // descriptor's grants never reach it, so the shared caller asks none.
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
  /** Each route handle's shared session, so a caller can name it stale. */
  const sources = new WeakMap<object, ElectronDaemonSession<C>>();
  /** Sessions a replacing get opened after an adoption. */
  const refreshed = new WeakSet<ElectronDaemonSession<C>>();
  /** Each shared session's in-flight route calls, by that route's lifetime. */
  const calls = new WeakMap<
    ElectronDaemonSession<C>,
    Set<{ readonly life: AbortSignal }>
  >();
  const busy = (session: ElectronDaemonSession<C>): boolean =>
    Array.from(calls.get(session) ?? []).some(({ life }) => !life.aborted);
  /** Wakes waiting for a shared session to have no call in flight. */
  const idlers = new WeakMap<ElectronDaemonSession<C>, Set<() => void>>();
  /** Wakes a shared session's waiters once no route call is in flight. */
  const settle = (session: ElectronDaemonSession<C>): void => {
    if (!busy(session))
      for (const wake of Array.from(idlers.get(session) ?? [])) wake();
  };
  const views = new WeakMap<
    ElectronDaemonSession<C>,
    WeakMap<AbortSignal, Map<string, ElectronDaemonSession<C>>>
  >();
  /**
   * One route's handle on a shared session. Its signal and calls end with
   * the route's own owner, and its close detaches it and drops its lease
   * registrations; neither ever closes the shared socket other routes use.
   */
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
    // An owner that ended while the shared session was set up gets no handle.
    if (owner.aborted) throw closed();
    const token = (viewSeq += 1);
    // The route's own lifetime: its owner, or a close of this handle.
    const routeLife = new AbortController();
    const life = routeLife.signal;
    const removals = new Set<() => void>();
    const streams = new Set<{ close(): void }>();
    const end = (): void => {
      owner.removeEventListener('abort', end);
      session.signal.removeEventListener('abort', forget);
      if (!life.aborted) routeLife.abort();
      // Its unanswered calls stop counting as busy now, not when they settle.
      settle(session);
      for (const remove of Array.from(removals)) remove();
      for (const stream of Array.from(streams)) {
        streams.delete(stream);
        try {
          stream.close();
        } catch {
          // Closing a route's stream never fails another route.
        }
      }
      if (byId?.get(id) === handle) byId.delete(id);
    };
    // The shared session ending drops this handle and its owner listener.
    const forget = (): void => end();
    // A session that already ended gets no handle: its own typed reason.
    if (session.signal.aborted) {
      const reason =
        session.signal.reason instanceof CanopyClientError
          ? session.signal.reason
          : closed();
      throw owner.aborted ? reason : markPreForwardRefusal(reason);
    }
    owner.addEventListener('abort', end, { once: true });
    session.signal.addEventListener('abort', forget, { once: true });
    /** A stream the route opened: closed with the route, untracked on close. */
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
    /**
     * A call's options with the route's lifetime joined to its signal, so the
     * client abandons it when the route ends, and its frame listener muted
     * from then on, frames delivered before the open answers included.
     */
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
    /** Every method ends with the route; `close` detaches only this route. */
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
          // An answer that lands after the route ended is not its answer,
          // as a closed dedicated session's was not.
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
        // Namespaced per route and owner handle: keys never replace another's.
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
          // A replay can end the route before the remover is kept.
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
      // Detaches only this route: the shared socket stays for the others.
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
      return admit(
        caller,
        () => observed(caller, get(caller, owner, getOptions, false, lane)),
        lane,
      )
        .then((session) =>
          routed.route ? view(session, routed.route) : session,
        )
        .catch((error: unknown): never => {
          // A requester that ended gets its cancellation, never a setup
          // failure it could read as leave to fall back in process.
          if (requester.aborted) throw cancelledError();
          // An attach failure that settles once recovery began is its refusal.
          if (hold() === 'recovery' && daemonUnreachableReason(error) !== null)
            throw electronDaemonRefusal();
          // A pool or session close during acquisition (not requester
          // cancellation) proved nothing was forwarded.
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
      // Anything but a busy refusal or a route handle never reads as idle.
      if (!session || requester.aborted) return Promise.resolve(false);
      // Already idle (its last call settled before this wait): no waiter.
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
    acquire(raw, requester): Promise<ElectronDaemonAcquired<C>> {
      const routed = route(raw, requester);
      if (routed.route?.owner.aborted) return cancelledRoute();
      const { caller, owner, lane } = routed;
      return admit(
        caller,
        async () => {
          if (hold() !== 'none') throw electronDaemonRefusal();
          const parsed = CanopyCallerDescriptorSchema.safeParse(caller);
          const key = parsed.success ? keyFor(parsed.data, lane) : '';
          const backoff = backoffs.get(key);
          const lifted =
            backoff !== undefined &&
            (backoff.reaches !== reaches || backoff.tries !== tries());
          if (backoff && !lifted) throw electronDaemonRefusal();
          const before = entries.get(key);
          const session = await observed(
            caller,
            get(caller, owner, { reprobe: lifted }, true, lane),
          );
          const entry = entries.get(key);
          // Checked again after the attach: a hold that started meanwhile, a
          // lease reconnecting, or a failure a read recorded meanwhile on this
          // session still refuses it. Only the backoff this call lifted clears.
          if (
            hold() !== 'none' ||
            !entry?.live() ||
            backoffs.get(key) !== backoff
          ) {
            // A session this call opened is never handed out, and a hold
            // refuses every pre-flight read: either one's lease and client go
            // now, so nothing renews or reconnects under the owner's
            // long-lived signal. A session handed out earlier that is only
            // reconnecting stays with the callers already using it.
            // A shared session other routes already use stays theirs: W5
            // recovery fences and disposes it, never one route's refusal.
            if (
              entry &&
              (entry !== before || (hold() !== 'none' && !entry.shared))
            ) {
              const closing = entry.close().catch(ignore);
              void retire(entry);
              if (entries.get(key) === entry) entries.delete(key);
              await closing;
            }
            throw electronDaemonRefusal();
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
      // Budget waiters end now; each refuses as cancelled after its loop.
      wakeRoomWaiters();
      if (sweeper !== undefined) clearInterval(sweeper);
      sweeper = undefined;
      disposing ??= (async (): Promise<void> => {
        const owned = Array.from(entries.values());
        entries.clear();
        const closings = owned.map((entry) => entry.close());
        owned.forEach((entry) => void retire(entry));
        const outcomes = await Promise.allSettled(closings);
        // Quiesce waits for every socket, swept and evicted ones included,
        // within one more cleanup bound.
        let bound: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(Array.from(drains)),
          new Promise<void>((resolve) => {
            bound = setTimeout(resolve, options.cleanupTimeoutMs ?? 5_000);
          }),
        ]);
        clearTimeout(bound);
        await Promise.allSettled(Array.from(admissions.values()));
        // A cleanup that timed out still fails disposal, as before.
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

/** A session client a {@link createElectronDaemonRouteSessions} route can probe. */
type RouteSessionClient = Connection & {
  readonly manifest: { has(kind: 'operations', name: string): boolean };
};

type RouteHandoverResult = 'adopted' | 'failed' | 'timed_out' | 'aborted';

interface RouteHandoverReattach<C extends RouteSessionClient> {
  readonly entry: ElectronDaemonSession<C>;
  readonly handoverState: RouteHandoverResult;
}

/** Everything a single-writer daemon route supplies to its shared session runner. */
export interface ElectronDaemonRouteSessionOptions<
  C extends RouteSessionClient,
> {
  /** The route's operations; a session offering any of them serves the route. */
  readonly operations: readonly string[];
  readonly clientInstanceId: string;
  readonly grants: CanopyCallerDescriptor['grants'];
  /** Whether this host routes to the daemon at all. */
  readonly selected: () => boolean;
  /**
   * The retryable outage refusal (kind `unavailable`); a busy shared socket's
   * refusal comes as `cause`, for `idle()`.
   */
  readonly unavailable: (cause?: unknown) => Error;
  /** The adopted current-build daemon does not offer the operation. */
  readonly notOffered: () => Error;
  readonly connections: () => Pick<
    ElectronDaemonConnectionService<C>,
    'get' | 'idle'
  >;
  readonly filesContext: () => Promise<{
    readonly authorityId: string;
    readonly canonicalDataRoot: string;
  }>;
  /** Whether the daemon's data root is this app's. */
  readonly sameDataRoot: (canonicalDataRoot: string) => Promise<boolean>;
  readonly health: {
    readonly isLatched: () => boolean;
    readonly enableConsumer: () => void;
    readonly noteFallback: (reason: BackgroundServiceUnreachableReason) => void;
  };
  readonly onLeaseActive: (listener: () => void) => () => void;
  /** Bounded owner-credential adoption (`getDaemonOwnerSession({ reprobe: true })`). */
  readonly adoptOwner: () => Promise<unknown>;
  /** Whether `identity` is an admitted surviving daemon of another build. */
  readonly isAnotherBuild: (identity: C['identity']) => boolean;
  readonly handoverBoundMs?: number;
  readonly rpcTimeoutMs?: number;
  /**
   * Operations whose wire contract declares `core.runtime.outcomeUnknown`:
   * gives the daemon a bounded reply grace after `deadlineAt` and reports an
   * unanswered post-dispatch timeout, disconnect, or lease loss as
   * non-retryable `core.runtime.outcomeUnknown` instead of retryable
   * `unavailable`.
   */
  readonly outcomeUnknownOperations?: readonly string[];
  readonly deadlineReplyGraceMs?: number;
}

export interface ElectronDaemonRouteSessions<C extends RouteSessionClient> {
  /**
   * Sends one call on the route's shared session under a bounded acquisition
   * and a `deadlineAt` the daemon enforces. Every outage, lease refusal or
   * deadline answers `unavailable`; nothing runs in process.
   */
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
  /** Incremented on each late owner adoption or lease recovery. */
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

/**
 * One single-writer daemon route's main-process session (CAN-9905): an
 * ordinary desktop session reused across calls; when a surviving daemon does
 * not offer the route to it, one shared bounded owner handover and reprobe;
 * recovery notifications on late adoption or lease reacquisition; and a
 * per-call deadline the daemon checks before publishing a write.
 */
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
      } catch {
        // A listener never breaks the handover notification.
      }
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
    // Activation is global. An unrelated lease becoming active after an
    // RPC timeout or an ordinary renewal says nothing about this route.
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

  /** Records the route's session; true when that notified a recovery. */
  function recordOfferedSession(
    entry: ElectronDaemonSession<C>,
    client: C,
  ): boolean {
    if (!offersRoute(client)) return false;
    // An offer alone cannot establish recovery. Require an active lease
    // and compare IDs because a renewal replaces the record in place.
    const leaseId =
      entry.lease?.state === 'active'
        ? (entry.lease.lease?.leaseId ?? null)
        : null;
    // A replacement after a retryable failure (another session, or this
    // session's client or lease replaced under it) is the route recovering
    // (CAN-9910): its lease may have gone active before this record, so no
    // later lease event would tell the listeners.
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
      // Only reached after a live unprivileged attach, never when the daemon
      // is unreachable. Trigger bounded owner-credential adoption so the
      // single reprobe that follows can prove desktop peer identity against a
      // surviving daemon. If adoption completes after the wait timed out,
      // `onLateAdopted` reprobes and notifies listeners only once the adopted
      // daemon actually advertises the route's operations.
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
    // Observe the rejection before any early throw so a stalled pre-RPC step
    // that settles later never causes an unhandled rejection.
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

  /**
   * After a verified adoption, reprobe naming the stale shared sessions. If
   * another route's call keeps the socket busy, the replacement is deferred
   * until that session is idle, then made once; recovery is notified only once
   * the fresh session offers the route. A route reset cancels the wait.
   */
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
          // Only a busy refusal retries, once the session it named is idle,
          // even if that read settled before this wait; never on an owner
          // abort or any other cancellation.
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
    // On a shared session, close only detaches this route and the socket
    // keeps its pre-adoption handshake, so a reprobe after a verified
    // adoption names the stale sessions for the connection service to
    // replace with a fresh one. A failed claim changed no credential.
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
      // Drain and close any unprivileged session that was already connecting
      // before handover started so the post-adoption `reprobe: true` below is
      // guaranteed to open a fresh handshake carrying the adopted peer proof.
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
          // Busy shared session: replace once it is idle, then notify.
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
    // Chain `.finally` onto `.catch` so a timed-out handover never creates a
    // detached rejected promise and emits `unhandledRejection`.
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
        // Only report capability_unavailable (retry: never) when owner
        // credential adoption succeeded against the current build's daemon; a
        // transient claim failure or an admitted surviving older-build daemon
        // stays retryable so queued callers and mounted renderers recover once
        // the current daemon takes over.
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
    // If another caller of this route is already performing owner handover and
    // reattachment, share that single handover instead of starting a
    // concurrent pre-adoption ordinary connection that would pollute the
    // connection cache.
    if (inFlightHandoverReattach !== null) {
      return joinActiveHandover(inFlightHandoverReattach);
    }
    let entry: ElectronDaemonSession<C>;
    // Pass the stable route-lifetime `owner.signal` to `connections.get()` so
    // overlapping requests reuse one shared session instead of closing each
    // other's connection, while bounding this caller's wait on `signal`.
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
        // If a slow initial lease/connection acquisition finishes AFTER this
        // caller's per-call deadline and offers the operation, notify recovery
        // listeners once so mounted renderers retry without ever broadcasting
        // for a daemon that lacks the route.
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
    // Recheck for an active handover BEFORE dereferencing `entry.client`: a
    // sibling caller may have closed the shared unprivileged session right
    // after `initialGet` resolved, which makes `entry.client` throw
    // `cancelled`.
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
      // A reopened desktop can attach as an ordinary peer to a surviving
      // daemon before owner handover adopts the peer credential. Share one
      // handover + reprobe across concurrent callers, using the same bounded
      // waiter + late-completion notifier for the starter and joiners, so no
      // pre-adoption ordinary session survives into reprobe or silently drops
      // recovery notifications when a delayed replacement lease completes.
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
    // Bound the pre-RPC acquisition phase (host context, dataRoot
    // verification, connection setup, and owner handover) so a stalled host
    // or filesystem lookup cannot keep tracked writes open and block cleanup
    // indefinitely. An expired acquisition rejects retryably without sending
    // a late RPC.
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
    // Fire strictly after Date.now() >= localAbortAtMs on the shared host clock
    // so when a daemon write times out, core-daemon's synchronous deadlineAt
    // check before rename() has already fired and (for outcome-unknown
    // operations) had a bounded reply grace window to deliver its verdict.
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
      // Suppress unhandled rejection if the bounded deadline wins the race
      // while a wedged transport settles later.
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
        // The daemon's own pre-submit verdict: nothing was written, so keep
        // its retry directive rather than inferring an unknown outcome.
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
        // A daemon-confirmed lease refusal on an open socket is an
        // authoritative pre-submit answer (post-submit lease loss on
        // outcome-unknown operations arrives as `core.runtime.outcomeUnknown`
        // above), so it stays retryable instead of turning into unknown outcome.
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
        // A lease refusal is the daemon's authoritative pre-admission answer:
        // the call never reached dispatch, so it stays retryable. Lease loss
        // after a write was submitted arrives as the daemon's own
        // `core.runtime.outcomeUnknown` and is rethrown above.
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
