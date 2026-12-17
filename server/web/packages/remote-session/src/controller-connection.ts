import {
  CLOCK_BASE_DRIFT_MS,
  CoreCallResultSchema,
  HelloResultSchema,
  InvokeParamsSchema,
  PairRevokeResultSchema,
  REMOTE_CORE_GATE_CODES,
  REMOTE_CORE_OPERATIONS,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_MISMATCH_CODE,
  REMOTE_PROTOCOL_VERSION,
  RemoteTransportDisconnectedError,
  SecretRequestSettleParamsSchema,
  SecretRequestSettleResultSchema,
  SessionClockReadingSchema,
  SessionEndedParamsSchema,
  UNKNOWN_METHOD_CODE,
  UnknownRemoteMethodError,
  UploadPutResultSchema,
  WEB_CONTROLLER_MIN_PROTOCOL_VERSION,
  chatStateUsesCodex,
  expiryOnHostClock,
  inheritedPersistentPromptTarget,
  requestsCodexPersistentEffort,
  unknownMethodMessage,
  withoutSendSteerIntent,
  type BrowserRemoteIpcTransport,
  type ControllerKind,
  type CoreCallResult,
  type HelloParams,
  type HelloResult,
  type HostedDelegation,
  type InvokeDeadline,
  type RemoteSurface,
  type RemoteVersion,
  type SecretRequestSettleParams,
  type SecretRequestSettleResult,
  type SessionClockBase,
} from '@canopy/protocol/remote-control';
import {
  HostUnsupportedError,
  RemoteSessionError,
  type HostSecurityFeature,
} from './errors';
import { RpcClosedError, RpcPeer, RpcRemoteError } from './rpc-peer';
import { defaultScheduler, type SchedulerPort } from './scheduler';
import type { RemoteSessionManager, SecureSession } from './session-manager';

/** How this controller identifies itself in `session.hello`. */
export interface ControllerProfile {
  kind: ControllerKind;
  /** This build's version; `protocolVersion` is its `REMOTE_PROTOCOL_VERSION`. */
  version: RemoteVersion;
  /**
   * Oldest host protocol this controller accepts. Restricted kinds (browser,
   * hosted, mobile) may accept any newer host that affirmatively advertises
   * controller profiles; desktop controllers require an exact match.
   */
  minVersion: number;
  /**
   * Offers the exact (`local:`/`remote:`) worktree base-branch mode in hello.
   * A host that agrees lists exact branch catalogues and admits exact bases.
   */
  exactWorktreeBaseBranch?: boolean;
  /**
   * Declares `coreCalls` in hello: this controller reaches the operations
   * the host lists over `core.call`, so the host refuses their channels
   * (CAN-8398 4b-1).
   */
  coreCalls?: boolean;
}

/**
 * The hello profile of a web controller: a browser tab, or the hosted agent
 * the web server runs for MCP Remote Control. It reports this build's
 * protocol and accepts any host from `WEB_CONTROLLER_MIN_PROTOCOL_VERSION`
 * up, so a desktop a release behind the web stays controllable. Host
 * features are checked separately (`assertHostSupportsController`). A
 * browser offers the exact worktree base-branch mode (CAN-7437) and lists
 * directories over `core.call` (CAN-8398 4b-1); the hosted agent keeps the
 * legacy short-name catalogue and the channels.
 */
export function webControllerProfile(
  kind: Extract<ControllerKind, 'browser' | 'hosted'>,
  appVersion: string,
): ControllerProfile {
  return {
    kind,
    version: { protocolVersion: REMOTE_PROTOCOL_VERSION, appVersion },
    minVersion: WEB_CONTROLLER_MIN_PROTOCOL_VERSION,
    ...(kind === 'browser'
      ? { exactWorktreeBaseBranch: true, coreCalls: true }
      : {}),
  };
}

/** Host security features this controller will rely on for a session. */
export interface RequiredHostFeatures {
  hostedDelegation?: boolean;
  pairingProof?: boolean;
}

/** Hello timeout, as the desktop controller uses. */
export const SESSION_HELLO_TIMEOUT_MS = 15_000;
/** The host stores the values, then settles the agent's wait. */
const SECRET_REQUEST_SETTLE_TIMEOUT_MS = 30_000;

/**
 * Checks a host's `session.hello` answer for this controller. A restricted
 * controller needs `features.controllerProfiles` (plus `hostedDelegation` or
 * `pairingProof` when it uses them) and a host protocol of at least
 * `minVersion`; a desktop controller needs the exact protocol version.
 * Throws `HostUnsupportedError` otherwise; the caller must not retry with
 * another version.
 */
export function assertHostSupportsController(
  hello: HelloResult,
  profile: ControllerProfile,
  required: RequiredHostFeatures = {},
): void {
  const hostVersion = hello.version?.protocolVersion;
  if (profile.kind === 'desktop') {
    if (hostVersion !== profile.version.protocolVersion) {
      throw new HostUnsupportedError(['protocolVersion']);
    }
    return;
  }
  const missing: HostSecurityFeature[] = [];
  if (hostVersion === undefined || hostVersion < profile.minVersion) {
    missing.push('protocolVersion');
  }
  const features = hello.features;
  if (features?.controllerProfiles !== true) missing.push('controllerProfiles');
  if (
    required.hostedDelegation === true &&
    features?.hostedDelegation !== true
  ) {
    missing.push('hostedDelegation');
  }
  if (required.pairingProof === true && features?.pairingProof !== true) {
    missing.push('pairingProof');
  }
  if (missing.length > 0) throw new HostUnsupportedError(missing);
}

/**
 * Sends `session.hello` on a fresh RPC peer and validates the answer for this
 * controller. A protocol-mismatch refusal or an unknown method (a host too
 * old to serve hello where it is needed) becomes `HostUnsupportedError`.
 */
export async function helloHost(
  rpc: RpcPeer,
  profile: ControllerProfile,
  required: RequiredHostFeatures = {},
): Promise<HelloResult> {
  const params: HelloParams = {
    version: profile.version,
    controller: { kind: profile.kind, minVersion: profile.minVersion },
    ...(profile.exactWorktreeBaseBranch === true
      ? { exactWorktreeBaseBranch: true }
      : {}),
    ...(profile.coreCalls === true ? { coreCalls: true } : {}),
    // This build parses `reason` in a secret-request.settle result.
    secretRequestSettleReason: true,
    ...(profile.kind === 'browser' ? { codexPersistentEffort: true } : {}),
    // Its core calls carry an expiry on the host's clock (CAN-4182, 8398 4a).
    expiries: true,
  };
  let answer: unknown;
  try {
    answer = await rpc.request(REMOTE_METHODS.hello, params, {
      timeoutMs: SESSION_HELLO_TIMEOUT_MS,
    });
  } catch (error) {
    if (
      error instanceof RpcRemoteError &&
      (error.code === REMOTE_PROTOCOL_MISMATCH_CODE ||
        error.code === UNKNOWN_METHOD_CODE ||
        error.message === unknownMethodMessage(REMOTE_METHODS.hello))
    ) {
      throw new HostUnsupportedError(['protocolVersion'], error.message);
    }
    throw error;
  }
  const hello = HelloResultSchema.parse(answer);
  assertHostSupportsController(hello, profile, required);
  return hello;
}

export type ControllerConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'error';

export interface ControllerConnectionOptions {
  sessions: RemoteSessionManager;
  /** The paired host and its pinned public key. */
  host: { deviceId: string; publicKey: string };
  controller: ControllerProfile;
  /**
   * Hosted delegation for the session manager's identity. Required features
   * then include `hostedDelegation`; once it expires the connection stops
   * with `delegation_expired` instead of reconnecting.
   */
  delegation?: HostedDelegation;
  scheduler?: SchedulerPort;
  onStatusChange?: (
    status: ControllerConnectionStatus,
    error: Error | null,
  ) => void;
  /** A dropped session was re-established; resubscribe host-side interest. */
  onReconnected?: () => void;
  /** The open session closed or the connection was released. */
  onSessionEnded?: () => void;
  /**
   * Serves host → controller requests (`dialog.open` and the like). Without
   * it the controller answers with an unknown-method error, as releases
   * that predate a method do.
   */
  onHostRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** Reconnect after an unexpected drop (default true). */
  autoReconnect?: boolean;
  /**
   * Observes an `on` listener that threw; delivery to the other listeners
   * goes on either way. Receives the thrown value as is. Default: dropped.
   */
  onListenerError?: (error: unknown) => void;
  /**
   * Observes a failed background reconnect (backoff timer or `retryNow`),
   * which no caller awaits. The status still changes to `error` as before.
   * Receives the thrown value as is. Default: dropped.
   */
  onReconnectError?: (error: unknown) => void;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

/** This device's monotonic clock, which pauses while it sleeps. */
const monotonicNow = (): number => globalThis.performance.now();

const ENDED_MESSAGES = {
  disconnected: 'The other computer ended this session.',
  revoked: 'The other computer no longer allows this device to control it.',
} as const;

/**
 * A controller's control connection to one paired host, exposing the shared
 * `RemoteIpcTransport`:
 *
 * - `invoke` maps to `ipc.invoke { channel, args }` with no deadline. If the
 *   session drops first it rejects with `RemoteTransportDisconnectedError`
 *   (outcome unknown) and is never replayed. Without an open session (and
 *   none being opened) it rejects with `not_connected` and sends nothing.
 * - `send` maps to the `ipc.send` event and is dropped while disconnected.
 * - `on` filters `ipc.push` events by channel. Pushes addressed to another
 *   controller surface (the desktop App Advisor window) are not delivered.
 * - {@link transportFor} gives the same transport for another surface: its
 *   calls name that surface, so the host serves them from that surface's
 *   bridge, and it receives that surface's pushes plus untargeted ones.
 *
 * After an unexpected drop it reconnects with backoff unless the host ended
 * the session on purpose, refused this controller, or the delegation expired.
 */
export class RemoteControllerConnection {
  private rpc: RpcPeer | null = null;
  private pendingRpc: RpcPeer | null = null;
  private connecting: Promise<RpcPeer> | null = null;
  private wanted = false;
  private generation = 0;
  /** Set when reconnecting cannot help; cleared by `connect()`. */
  private terminalError: Error | null = null;
  private hadSession = false;
  private retryTimer: unknown = null;
  private attempt = 0;
  private statusValue: ControllerConnectionStatus = 'idle';
  private errorValue: Error | null = null;
  private helloValue: HelloResult | null = null;
  /** The open session's clock, from its hello or a later read. */
  private clockBase: SessionClockBase | null = null;
  private clockRefresh: Promise<void> | null = null;
  /** Core calls waiting on the session being opened, ended by `close()`. */
  private readonly closeWaiters = new Set<() => void>();
  private readonly listeners = new Map<
    RemoteSurface,
    Map<string, Set<(...args: unknown[]) => void>>
  >();
  private readonly transports = new Map<
    RemoteSurface,
    BrowserRemoteIpcTransport
  >();
  private readonly scheduler: SchedulerPort;
  readonly transport: BrowserRemoteIpcTransport;

  constructor(private readonly options: ControllerConnectionOptions) {
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.transport = this.transportFor('main');
  }

  /**
   * The transport for one controller surface. `main` is {@link transport};
   * `app-advisor` is the App Advisor surface, where the host delivers
   * Orchestrator questions. One instance per surface.
   */
  transportFor(surface: RemoteSurface): BrowserRemoteIpcTransport {
    const existing = this.transports.get(surface);
    if (existing) return existing;
    const transport: BrowserRemoteIpcTransport = {
      invoke: (channel, ...args): Promise<unknown> =>
        this.invoke(channel, args, surface),
      invokeWithInstallRefreshToken: (channel, args, installRefreshToken) =>
        this.invoke(channel, args, surface, installRefreshToken),
      invokeWithDeadline: (channel, args, deadline) =>
        this.invoke(channel, args, surface, undefined, deadline),
      send: (channel, ...args): void => this.send(channel, args, surface),
      on: (channel, listener): (() => void) =>
        this.on(channel, listener, surface),
    };
    this.transports.set(surface, transport);
    return transport;
  }

  /**
   * Stores a file on the host (`upload.put`) and returns its path there.
   * Not retried: a drop before the answer rejects with an unknown outcome.
   */
  async upload(fileName: string, bytes: Uint8Array): Promise<string> {
    const rpc = await this.openRpc(REMOTE_METHODS.uploadPut);
    try {
      return UploadPutResultSchema.parse(
        await rpc.request(
          REMOTE_METHODS.uploadPut,
          { fileName, bytes },
          { timeoutMs: null },
        ),
      ).path;
    } catch (error) {
      if (error instanceof RpcClosedError)
        throw new RemoteTransportDisconnectedError(REMOTE_METHODS.uploadPut);
      throw error;
    }
  }

  /** Calls sent on the open session and not yet answered or timed out. */
  get pendingCalls(): number {
    return this.rpc?.pendingRequests ?? 0;
  }

  get status(): ControllerConnectionStatus {
    return this.statusValue;
  }

  get error(): Error | null {
    return this.errorValue;
  }

  get hostInfo(): HelloResult | null {
    return this.helloValue;
  }

  /** Opens (or keeps) the session; resolves with the host's hello. */
  async connect(): Promise<HelloResult> {
    this.wanted = true;
    // Asking again is the user's choice to retry after a terminal refusal.
    this.terminalError = null;
    await this.ensure();
    const hello = this.helloValue;
    if (hello === null)
      throw new RemoteSessionError('not_connected', 'Not connected.');
    return hello;
  }

  /**
   * Asks the host to forget this controller's own pairing (for a delegated
   * hosted session, the root it acts for), then ends the session. Requires
   * the host's `pairRevoke` feature. Not retried: a disconnect before the
   * answer leaves the outcome unknown and rejects.
   */
  async revokeOwnPairing(): Promise<void> {
    const rpc = await this.ensure();
    if (this.helloValue?.features?.pairRevoke !== true)
      throw new HostUnsupportedError(['pairRevoke']);
    try {
      PairRevokeResultSchema.parse(
        await rpc.request(
          REMOTE_METHODS.pairRevoke,
          {},
          { timeoutMs: SESSION_HELLO_TIMEOUT_MS },
        ),
      );
    } catch (error) {
      if (error instanceof RpcClosedError)
        throw new RemoteTransportDisconnectedError(REMOTE_METHODS.pairRevoke);
      throw error;
    }
    this.close();
  }

  /**
   * Answers a waiting RequestSecrets form on the host
   * (`secret-request.settle`, U7). Requires an open session and the host's
   * `secretRequestSettle` feature: without either nothing is sent, and it
   * never opens or waits for a session. Not retried: a disconnect before
   * the answer leaves the outcome unknown and rejects, and the host takes
   * only the first answer anyway.
   */
  async settleSecretRequest(
    params: SecretRequestSettleParams,
  ): Promise<SecretRequestSettleResult> {
    // Checked before anything is sent, so a bad value never leaves.
    const request = SecretRequestSettleParamsSchema.safeParse(params);
    if (!request.success)
      throw new RemoteSessionError(
        'invalid_request',
        'Check the secrets and try again.',
      );
    // Only over the session that is open now: the values never wait for a
    // reconnect, and a computer that is offline is refused, not queued.
    const rpc = this.rpc;
    if (rpc === null || rpc.isClosed)
      throw new RemoteSessionError(
        'not_connected',
        `"${REMOTE_METHODS.secretRequestSettle}" was not sent: not connected.`,
      );
    if (this.helloValue?.features?.secretRequestSettle !== true)
      throw new HostUnsupportedError(
        ['secretRequestSettle'],
        'Your computer needs an update before it can take secrets from here.',
      );
    try {
      return SecretRequestSettleResultSchema.parse(
        await rpc.request(REMOTE_METHODS.secretRequestSettle, request.data, {
          timeoutMs: SECRET_REQUEST_SETTLE_TIMEOUT_MS,
        }),
      );
    } catch (error) {
      if (error instanceof RpcClosedError)
        throw new RemoteTransportDisconnectedError(
          REMOTE_METHODS.secretRequestSettle,
        );
      throw error;
    }
  }

  /** Retries now instead of waiting out the backoff (host came online). */
  retryNow(): void {
    if (
      !this.wanted ||
      this.terminalError !== null ||
      (this.rpc && !this.rpc.isClosed) ||
      this.connecting
    ) {
      return;
    }
    if (this.retryTimer !== null) this.scheduler.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.attempt = 0;
    this.reconnect();
  }

  /** Ends the session and stops reconnecting. Listeners stay registered. */
  close(): void {
    this.wanted = false;
    this.generation += 1;
    this.connecting = null;
    if (this.retryTimer !== null) this.scheduler.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const rpc = this.rpc;
    this.rpc = null;
    rpc?.close('closed');
    this.pendingRpc?.close('closed');
    this.pendingRpc = null;
    this.hadSession = false;
    for (const closed of this.closeWaiters) closed();
    this.options.onSessionEnded?.();
    this.setStatus('idle', null);
  }

  private ensure(): Promise<RpcPeer> {
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    if (this.connecting) return this.connecting;
    if (this.terminalError !== null) return Promise.reject(this.terminalError);
    this.setStatus('connecting', null);
    const generation = this.generation;
    const connecting = this.open(generation);
    this.connecting = connecting;
    void connecting.then(
      () => {
        if (this.connecting === connecting) this.connecting = null;
      },
      (error: unknown) => {
        if (this.connecting === connecting) this.connecting = null;
        if (generation !== this.generation) return;
        this.setStatus(
          'error',
          error instanceof Error ? error : new Error('Could not connect.'),
        );
        this.scheduleRetry();
      },
    );
    return connecting;
  }

  /** The open session's peer, or the one being opened; never a new one. */
  private async openRpc(channel: string): Promise<RpcPeer> {
    if (this.rpc && !this.rpc.isClosed) return this.rpc;
    // Never sent yet: waiting for the session being opened is not a replay.
    if (this.connecting) return this.connecting;
    throw new RemoteSessionError(
      'not_connected',
      `"${channel}" was not sent: not connected.`,
    );
  }

  /**
   * Whether the open session's hello listed `operation` at `version`, waiting
   * for a session being opened. A caller decides by this, never after a
   * refused call, whether to use `core.call` or its channel (CAN-8398 4b-1).
   */
  async listsCore(operation: string, version: number): Promise<boolean> {
    await this.openRpc(REMOTE_METHODS.coreCall);
    return this.helloValue?.coreOperations?.[operation] === version;
  }

  /**
   * {@link openRpc}, but rejected with `timeout` at `expiresAt` if the
   * session is still opening then. The open goes on for other callers.
   */
  private openRpcBy(channel: string, expiresAt: number): Promise<RpcPeer> {
    return new Promise((resolve, reject) => {
      const timer = this.scheduler.setTimeout(
        () =>
          reject(new RpcRemoteError('The call was out of time.', 'timeout')),
        Math.max(0, expiresAt - this.scheduler.now()),
      );
      this.openRpc(channel).then(
        (rpc) => {
          this.scheduler.clearTimeout(timer);
          resolve(rpc);
        },
        (error: unknown) => {
          this.scheduler.clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private async invoke(
    channel: string,
    args: readonly unknown[],
    surface: RemoteSurface,
    installRefreshToken?: string,
    /** Rpc-peer drops the request at its deadline; none waits for good. */
    deadline?: InvokeDeadline,
  ): Promise<unknown> {
    let rpc: RpcPeer;
    try {
      rpc = await (deadline === undefined
        ? this.openRpc(channel)
        : this.openRpcBy(channel, deadline.expiresAt));
      if (this.helloValue?.features?.codexPersistentEffort !== true) {
        const browser = this.options.controller.kind === 'browser';
        let refused = requestsCodexPersistentEffort(channel, args[0], {
          classifyPrompt: browser,
        });
        // Only inherited slash sends to an older desktop need a round trip.
        // Read and send on the same session, under the original deadline.
        const target =
          browser && !refused && channel === 'chat:command'
            ? inheritedPersistentPromptTarget(args[0])
            : undefined;
        if (target) {
          const { projectId, worktreeId, chatId } = target;
          const state = await rpc.request(
            REMOTE_METHODS.invoke,
            {
              channel: 'chat:get-state',
              args: [{ projectId, worktreeId }],
              ...(surface === 'main' ? {} : { surface }),
            },
            { expiresAt: deadline?.expiresAt },
          );
          refused = chatStateUsesCodex(state, chatId);
        }
        if (refused)
          throw new RpcRemoteError(
            'Update the paired computer to use Persistent effort.',
            'remote_arguments_refused',
          );
      }
    } catch (error) {
      deadline?.onSettled?.();
      if (error instanceof RpcClosedError)
        throw new RemoteTransportDisconnectedError(channel);
      throw error;
    }
    // Out of time once the session is open (maybe after a reconnect): unsent.
    if (deadline !== undefined && deadline.expiresAt <= this.scheduler.now()) {
      deadline.onSettled?.();
      throw new RpcRemoteError('The call was out of time.', 'timeout');
    }
    try {
      return await rpc.request(
        REMOTE_METHODS.invoke,
        {
          channel,
          // Read on the hello of the session this call goes out on.
          args: this.withAnnouncedSteerIntent(channel, args),
          ...(surface === 'main' ? {} : { surface }),
          ...(installRefreshToken === undefined ? {} : { installRefreshToken }),
        },
        // The caller's own deadline, so rpc-peer times out and checks at it.
        deadline === undefined
          ? { timeoutMs: null }
          : {
              expiresAt: deadline.expiresAt,
              ...(deadline.onSettled ? { onSettled: deadline.onSettled } : {}),
            },
      );
    } catch (error) {
      if (error instanceof RpcClosedError)
        throw new RemoteTransportDisconnectedError(channel);
      throw error;
    }
  }

  /**
   * Runs one core operation over `core.call` (CAN-8398 4a). Only an
   * operation the open session's hello listed at `version` is sent; any
   * other is refused here as `capability_unavailable`, as is every
   * `REMOTE_CORE_OPERATIONS` update operation, whose host skips the expiry
   * gate (updates keep their own session route). The call carries an
   * expiry on the host's session clock, and one `deadlineMs` covers it, its
   * clock reads and the wait for the host: a `stale_clock` refusal reads the
   * clock again and resends once, and a call out of time is refused here as
   * `deadline_exceeded` without being sent. The deadline starts here, so it
   * also covers waiting for a session being opened. It never falls back to a
   * channel. A session that closes while it is being opened rejects with
   * `RemoteSessionError` `not_connected` (the call was never sent); one that
   * drops during a clock read rejects with `RemoteTransportDisconnectedError`.
   * Once the call is sent, a drop rejects with
   * `RemoteTransportDisconnectedError`, and no answer by the deadline rejects
   * with `RpcRemoteError` `timeout`: either way the outcome is unknown, and the
   * call is never resent or reported as unsent. The deadline bounds when the
   * host may run the call (the host enforces it through the stamped expiry),
   * how long this device waits, and whether an answer is used: one that lands
   * once this device's wall clock passed the deadline is a timeout too, as the
   * session's RPC peer treats every late answer (CAN-9494). After the send,
   * the wait ends on the peer's timer, set on the budget left at send, or on
   * an answer; the peer's late-answer check uses the wall expiry it derives at
   * send. So a wall step or sleep after the send can delay a sent call's
   * timeout; it is never resent, and its outcome is unknown. A wait before the
   * send (the opening, a clock read) ends when its timer, set from the smaller
   * remainder as it starts, fires or the work settles; both clocks are checked
   * again before anything is sent, so a wall step during a wait can delay
   * `deadline_exceeded` but never lets a late call out. Closing the
   * connection ends a wait for the opening at once, as `not_connected`.
   */
  async coreCall(
    operation: string,
    version: number,
    params: unknown,
    options: { deadlineMs: number },
  ): Promise<CoreCallResult> {
    const deadline = monotonicNow() + options.deadlineMs;
    const wallDeadline = this.scheduler.now() + options.deadlineMs;
    // A sleep pauses the monotonic clock but not the wall one: whichever runs
    // out first ends the budget, so a wall step can only shorten it. A wall
    // step forward can end a call early; that is deliberate, it fails closed.
    const left = (now = this.localClocks()): number =>
      Math.min(deadline - now.monotonic, wallDeadline - now.wall);
    // The budget and the expiry come from one clock sample, so the expiry
    // never outlasts the budget and nothing is sent with none left.
    const stamp = ():
      | { expiry: { generation: number; at: number }; budget: number }
      | undefined => {
      const now = this.localClocks();
      const budget = left(now);
      const expiry = budget > 0 ? this.expiryNow(budget, now) : undefined;
      return expiry && { expiry, budget };
    };
    const outOfTime: CoreCallResult = {
      ok: false,
      error: {
        kind: 'deadline_exceeded',
        message: 'The call ran out of time before it was sent.',
        retry: { kind: 'same_request' },
      },
    };
    const closedWhileOpening = (): RemoteSessionError =>
      new RemoteSessionError(
        'not_connected',
        `"${REMOTE_METHODS.coreCall}" was not sent: the session closed while opening.`,
      );
    let rpc: RpcPeer | 'closed' | undefined;
    let closedOn: () => void = () => undefined;
    try {
      rpc = await this.settledWithin(
        Promise.race([
          this.openRpc(REMOTE_METHODS.coreCall),
          new Promise<'closed'>((resolve) => {
            closedOn = (): void => resolve('closed');
            this.closeWaiters.add(closedOn);
          }),
        ]),
        left(),
      );
    } catch (error) {
      if (error instanceof RpcClosedError) throw closedWhileOpening();
      throw error;
    } finally {
      this.closeWaiters.delete(closedOn);
    }
    if (rpc === 'closed') throw closedWhileOpening();
    if (!rpc || left() <= 0) return outOfTime;
    // A status listener can close the session before the wait returns it.
    if (rpc.isClosed) throw closedWhileOpening();
    // Own keys only, as the host's gate checks them.
    if (Object.prototype.hasOwnProperty.call(REMOTE_CORE_OPERATIONS, operation))
      return {
        ok: false,
        error: {
          kind: 'capability_unavailable',
          message: `${operation} isn't served over core calls: its host skips the expiry gate.`,
          retry: { kind: 'never' },
        },
      };
    if (this.helloValue?.coreOperations?.[operation] !== version)
      return {
        ok: false,
        error: {
          kind: 'capability_unavailable',
          message: `This computer does not serve ${operation} version ${version}.`,
          retry: { kind: 'never' },
        },
      };
    for (let attempt = 0; ; attempt += 1) {
      let stamped = stamp();
      // A read is started only to be awaited, within the deadline; a read can
      // fail or be dropped (it spanned a sleep), so allow a second.
      for (let reads = 0; !stamped && reads < 2 && left() > 0; reads += 1) {
        this.refreshClock(rpc);
        await this.clockSettledWithin(rpc, left());
        stamped = stamp();
      }
      if (!stamped) return outOfTime;
      const { expiry, budget } = stamped;
      const stampedOn = this.clockBase;
      let answer: CoreCallResult;
      try {
        answer = CoreCallResultSchema.parse(
          await rpc.request(
            REMOTE_METHODS.coreCall,
            { operation, version, params, expiry },
            { timeoutMs: Math.ceil(budget) },
          ),
        );
      } catch (error) {
        if (error instanceof RpcClosedError)
          throw new RemoteTransportDisconnectedError(REMOTE_METHODS.coreCall);
        throw error;
      }
      if (
        !answer.ok &&
        answer.error.code === REMOTE_CORE_GATE_CODES.staleClock
      ) {
        // The rejected generation is never stamped again: the next send reads the clock.
        if (this.clockBase?.generation === expiry.generation)
          this.clockBase = null;
        if (attempt === 0) continue;
      }
      if (
        !answer.ok &&
        answer.error.code === REMOTE_CORE_GATE_CODES.deliveryExpired &&
        this.clockBase === stampedOn
      )
        // The base lagged the host (a delayed reading): the next call reads first.
        // Identity, not generation: a newer same-generation base didn't lag.
        this.clockBase = null;
      return answer;
    }
  }

  /** An expiry `budgetMs` after `now`, or none without a usable clock base. */
  private expiryNow(
    budgetMs: number,
    now: { monotonic: number; wall: number },
  ): { generation: number; at: number } | undefined {
    const base = this.clockBase;
    return base ? expiryOnHostClock(base, budgetMs, now) : undefined;
  }

  private localClocks(): { monotonic: number; wall: number } {
    return { monotonic: monotonicNow(), wall: this.scheduler.now() };
  }

  /** Whether this device slept since `sent`: its wall clock ran ahead of its monotonic one. */
  private sleptSince(sent: { monotonic: number; wall: number }): boolean {
    const now = this.localClocks();
    return (
      Math.abs(now.wall - sent.wall - (now.monotonic - sent.monotonic)) >
      CLOCK_BASE_DRIFT_MS
    );
  }

  private baseFrom(reading: {
    reading: number;
    generation: number;
  }): SessionClockBase {
    return { ...reading, at: monotonicNow(), wall: this.scheduler.now() };
  }

  private refreshClock(rpc: RpcPeer): void {
    if (this.clockRefresh) return;
    const sent = this.localClocks();
    this.clockRefresh = rpc
      .request(REMOTE_METHODS.sessionClock, {})
      .then(
        (reading) => {
          const parsed = SessionClockReadingSchema.safeParse(reading);
          // A read this device slept through pairs an old reading with now.
          if (parsed.success && !this.sleptSince(sent) && this.rpc === rpc)
            this.clockBase = this.baseFrom(parsed.data);
        },
        () => undefined,
      )
      .finally(() => {
        this.clockRefresh = null;
      });
  }

  /**
   * Settles once a clock read under way has, but no later than `ms`. A peer
   * that closed meanwhile rejects as a disconnect, not a lapsed deadline.
   */
  private async clockSettledWithin(rpc: RpcPeer, ms: number): Promise<void> {
    await this.settledWithin(this.clockRefresh ?? Promise.resolve(), ms);
    if (rpc.isClosed)
      throw new RemoteTransportDisconnectedError(REMOTE_METHODS.coreCall);
  }

  /** `work`'s value, or undefined once `ms` passes first. */
  private async settledWithin<T>(
    work: Promise<T>,
    ms: number,
  ): Promise<T | undefined> {
    // Late rejections after the timer won are nobody's to handle.
    work.catch(() => undefined);
    let timer: unknown = null;
    try {
      return await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = this.scheduler.setTimeout(
            () => resolve(undefined),
            Math.max(0, ms),
          );
        }),
      ]);
    } finally {
      this.scheduler.clearTimeout(timer);
    }
  }

  /**
   * A send's steer request goes only to a host that announced it; without it
   * the message goes as a plain send and queues there (CAN-10289).
   */
  private withAnnouncedSteerIntent(
    channel: string,
    args: readonly unknown[],
  ): readonly unknown[] {
    return this.helloValue?.features?.chatSendSteerIntent === true
      ? args
      : withoutSendSteerIntent(channel, args);
  }

  private send(
    channel: string,
    requested: unknown[],
    surface: RemoteSurface,
  ): void {
    const args = this.withAnnouncedSteerIntent(channel, requested);
    if (
      this.helloValue?.features?.codexPersistentEffort !== true &&
      requestsCodexPersistentEffort(channel, args[0], {
        classifyPrompt: this.options.controller.kind === 'browser',
      })
    )
      return;

    const rpc = this.rpc;
    if (rpc && !rpc.isClosed)
      rpc.notify(
        REMOTE_EVENTS.ipcSend,
        surface === 'main' ? { channel, args } : { channel, args, surface },
      );
  }

  private on(
    channel: string,
    listener: (...args: unknown[]) => void,
    surface: RemoteSurface,
  ): () => void {
    const byChannel =
      this.listeners.get(surface) ??
      new Map<string, Set<(...args: unknown[]) => void>>();
    this.listeners.set(surface, byChannel);
    const set =
      byChannel.get(channel) ?? new Set<(...args: unknown[]) => void>();
    // A wrapper, so registering one function twice yields two removable entries.
    const entry = (...args: unknown[]): void => listener(...args);
    set.add(entry);
    byChannel.set(channel, set);
    return () => {
      set.delete(entry);
      if (set.size === 0 && byChannel.get(channel) === set)
        byChannel.delete(channel);
    };
  }

  private dispatchPush(payload: unknown): void {
    const parsed = InvokeParamsSchema.safeParse(payload);
    if (!parsed.success) return;
    const { channel, args, surface } = parsed.data;
    // A push without a surface goes to every surface, as to every window.
    const surfaces: readonly RemoteSurface[] =
      surface === undefined ? Array.from(this.listeners.keys()) : [surface];
    for (const target of surfaces) {
      const set = this.listeners.get(target)?.get(channel);
      if (!set) continue;
      for (const listener of Array.from(set)) {
        try {
          listener(...args);
        } catch (error) {
          // One listener's failure must not starve the others.
          this.observe(this.options.onListenerError, error);
        }
      }
    }
  }

  private async openSession(): Promise<SecureSession> {
    const delegation = this.options.delegation;
    if (
      delegation !== undefined &&
      delegation.expiresAt <= this.scheduler.now()
    ) {
      this.terminalError = new RemoteSessionError(
        'delegation_expired',
        'The agent session expired. Start a new one.',
      );
      throw this.terminalError;
    }
    return this.options.sessions.connect({
      peerDeviceId: this.options.host.deviceId,
      purpose: 'control',
      pinnedPeerPublicKey: this.options.host.publicKey,
      delegation: delegation ?? null,
    });
  }

  private async open(generation: number): Promise<RpcPeer> {
    const session = await this.openSession();
    if (generation !== this.generation) {
      session.close('closed');
      throw new RemoteSessionError('shut_down', 'The connection was closed.');
    }
    const rpc = new RpcPeer(session, {
      scheduler: this.scheduler,
      onRequest: (method, params): Promise<unknown> =>
        this.options.onHostRequest
          ? this.options.onHostRequest(method, params)
          : Promise.reject(new UnknownRemoteMethodError(method)),
      onEvent: (name, payload): void => {
        if (name === REMOTE_EVENTS.ended) {
          const ended = SessionEndedParamsSchema.safeParse(payload);
          if (ended.success) {
            this.terminalError = new RemoteSessionError(
              'session_ended',
              ENDED_MESSAGES[ended.data.reason],
            );
          }
          return;
        }
        if (name === REMOTE_EVENTS.push) this.dispatchPush(payload);
      },
    });
    rpc.onClose(() => this.handleDropped(rpc));
    this.pendingRpc = rpc;
    let hello: HelloResult;
    const helloSent = this.localClocks();
    try {
      hello = await helloHost(rpc, this.options.controller, {
        hostedDelegation: this.options.delegation !== undefined,
      });
      if (generation !== this.generation) {
        throw new RemoteSessionError('shut_down', 'The connection was closed.');
      }
      if (rpc.isClosed)
        throw new RemoteSessionError('not_connected', 'The session closed.');
    } catch (error) {
      if (
        error instanceof HostUnsupportedError &&
        generation === this.generation
      ) {
        this.terminalError = error;
      }
      // Never leave a session open that nothing will use.
      rpc.close('closed');
      throw error;
    } finally {
      if (this.pendingRpc === rpc) this.pendingRpc = null;
    }
    this.helloValue = hello;
    // A hello this device slept through: its first core call reads the clock.
    this.clockBase =
      hello.clock && !this.sleptSince(helloSent)
        ? this.baseFrom(hello.clock)
        : null;
    this.rpc = rpc;
    this.attempt = 0;
    const reconnected = this.hadSession;
    this.hadSession = true;
    this.setStatus('connected', null);
    if (reconnected) this.options.onReconnected?.();
    return rpc;
  }

  private handleDropped(rpc: RpcPeer): void {
    if (this.rpc !== rpc) return;
    this.rpc = null;
    this.options.onSessionEnded?.();
    if (!this.wanted) {
      this.setStatus('idle', null);
      return;
    }
    if (this.terminalError !== null) {
      this.setStatus('error', this.terminalError);
      return;
    }
    this.setStatus('connecting', null);
    this.scheduleRetry();
  }

  /**
   * A reconnect nobody awaits; its failure already sets the status. One a
   * `close()` superseded is not a failure.
   */
  private reconnect(): void {
    const generation = this.generation;
    void this.ensure().catch((error: unknown) => {
      if (generation === this.generation)
        this.observe(this.options.onReconnectError, error);
    });
  }

  /** Hands a failure to a host hook; a failing hook is contained. */
  private observe(
    hook: ((error: unknown) => void) | undefined,
    error: unknown,
  ): void {
    try {
      hook?.(error);
    } catch {
      // Observing a failure must not change how the connection behaves.
    }
  }

  private scheduleRetry(): void {
    if (
      !this.wanted ||
      this.retryTimer !== null ||
      this.terminalError !== null ||
      this.options.autoReconnect === false
    ) {
      return;
    }
    const min = this.options.minRetryDelayMs ?? 1_000;
    const max = this.options.maxRetryDelayMs ?? 15_000;
    const base = Math.min(max, min * 2 ** this.attempt);
    // Jitter, so controllers that lost a host together do not retry in step.
    const delay = base / 2 + this.scheduler.random() * (base / 2);
    this.attempt += 1;
    this.retryTimer = this.scheduler.setTimeout(() => {
      this.retryTimer = null;
      // A refusal since scheduling was already reported where it happened.
      if (this.wanted && this.terminalError === null) this.reconnect();
    }, delay);
  }

  private setStatus(
    status: ControllerConnectionStatus,
    error: Error | null,
  ): void {
    if (this.statusValue === status && this.errorValue === error) return;
    this.statusValue = status;
    this.errorValue = error;
    this.options.onStatusChange?.(status, error);
  }
}
