import {
  CLOCK_BASE_DRIFT_MS,
  CoreCallResultSchema,
  HelloResultSchema,
  InvokeParamsSchema,
  PairRevokeResultSchema,
  REMOTE_CORE_DEFAULT_DEADLINE_MS,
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
  withoutPluginBase,
  withoutSendSteerIntent,
  type BrowserRemoteIpcTransport,
  type ControllerKind,
  type CoreCallParams,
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
  CoreStreams,
  type CoreStreamListener,
  type CoreStreamSession,
} from './core-streams';
import {
  HostUnsupportedError,
  RemoteSessionError,
  type HostSecurityFeature,
} from './errors';
import { RpcClosedError, RpcPeer, RpcRemoteError } from './rpc-peer';
import { defaultScheduler, type SchedulerPort } from './scheduler';
import type { RemoteSessionManager, SecureSession } from './session-manager';

export interface ControllerProfile {
  kind: ControllerKind;
  version: RemoteVersion;
  minVersion: number;
  exactWorktreeBaseBranch?: boolean;
  coreCalls?: boolean;
}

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

export interface RequiredHostFeatures {
  hostedDelegation?: boolean;
  pairingProof?: boolean;
}

export const SESSION_HELLO_TIMEOUT_MS = 15_000;
const SECRET_REQUEST_SETTLE_TIMEOUT_MS = 30_000;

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
    secretRequestSettleReason: true,
    ...(profile.kind === 'browser' ? { codexPersistentEffort: true } : {}),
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
  host: { deviceId: string; publicKey: string };
  controller: ControllerProfile;
  delegation?: HostedDelegation;
  scheduler?: SchedulerPort;
  onStatusChange?: (
    status: ControllerConnectionStatus,
    error: Error | null,
  ) => void;
  onReconnected?: () => void;
  onSessionEnded?: () => void;
  onHostRequest?: (method: string, params: unknown) => Promise<unknown>;
  autoReconnect?: boolean;
  onListenerError?: (error: unknown) => void;
  onReconnectError?: (error: unknown) => void;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

const monotonicNow = (): number => globalThis.performance.now();

const OUT_OF_TIME: CoreCallResult = {
  ok: false,
  error: {
    kind: 'deadline_exceeded',
    message: 'The call ran out of time before it was sent.',
    retry: { kind: 'same_request' },
  },
};

const ENDED_MESSAGES = {
  disconnected: 'The other computer ended this session.',
  revoked: 'The other computer no longer allows this device to control it.',
} as const;

export class RemoteControllerConnection {
  private rpc: RpcPeer | null = null;
  private pendingRpc: RpcPeer | null = null;
  private connecting: Promise<RpcPeer> | null = null;
  private wanted = false;
  private generation = 0;
  private terminalError: Error | null = null;
  private hadSession = false;
  private retryTimer: unknown = null;
  private attempt = 0;
  private statusValue: ControllerConnectionStatus = 'idle';
  private errorValue: Error | null = null;
  private helloValue: HelloResult | null = null;
  private helloRefresh: Promise<void> | null = null;
  private clockBase: SessionClockBase | null = null;
  private clockRefresh: Promise<void> | null = null;
  private readonly closeWaiters = new Set<() => void>();
  private readonly listeners = new Map<
    RemoteSurface,
    Map<string, Set<(...args: unknown[]) => void>>
  >();
  private readonly transports = new Map<
    RemoteSurface,
    BrowserRemoteIpcTransport
  >();
  private readonly coreStreams: CoreStreams;
  private readonly scheduler: SchedulerPort;
  readonly transport: BrowserRemoteIpcTransport;

  constructor(private readonly options: ControllerConnectionOptions) {
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.coreStreams = new CoreStreams(this.scheduler, (error) =>
      this.observe(options.onListenerError, error),
    );
    this.transport = this.transportFor('main');
  }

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

  async connect(): Promise<HelloResult> {
    this.wanted = true;
    this.terminalError = null;
    await this.ensure();
    const hello = this.helloValue;
    if (hello === null)
      throw new RemoteSessionError('not_connected', 'Not connected.');
    return hello;
  }

  refreshHello(): Promise<void> {
    this.helloRefresh ??= this.readHelloAgain().finally(() => {
      this.helloRefresh = null;
    });
    return this.helloRefresh;
  }

  private async readHelloAgain(): Promise<void> {
    const rpc = await this.openRpc(REMOTE_METHODS.hello);
    try {
      const hello = await helloHost(rpc, this.options.controller);
      if (this.rpc === rpc) this.helloValue = hello;
    } catch (error) {
      if (error instanceof RpcClosedError)
        throw new RemoteTransportDisconnectedError(REMOTE_METHODS.hello);
      throw error;
    }
  }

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
    this.close('end-streams');
  }

  async settleSecretRequest(
    params: SecretRequestSettleParams,
  ): Promise<SecretRequestSettleResult> {
    const request = SecretRequestSettleParamsSchema.safeParse(params);
    if (!request.success)
      throw new RemoteSessionError(
        'invalid_request',
        'Check the secrets and try again.',
      );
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

  close(streams: 'pause-streams' | 'end-streams' = 'pause-streams'): void {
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
    if (streams === 'end-streams') this.coreStreams.end();
    else this.coreStreams.sessionClosed();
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
        if (this.terminalError !== null) this.coreStreams.end();
        this.setStatus(
          'error',
          error instanceof Error ? error : new Error('Could not connect.'),
        );
        this.scheduleRetry();
      },
    );
    return connecting;
  }

  private async openRpc(channel: string): Promise<RpcPeer> {
    if (this.rpc && !this.rpc.isClosed) return this.rpc;
    if (this.connecting) return this.connecting;
    throw new RemoteSessionError(
      'not_connected',
      `"${channel}" was not sent: not connected.`,
    );
  }

  async listsCore(operation: string, version: number): Promise<boolean> {
    await this.openRpc(REMOTE_METHODS.coreCall);
    return this.helloValue?.coreOperations?.[operation] === version;
  }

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
    if (deadline !== undefined && deadline.expiresAt <= this.scheduler.now()) {
      deadline.onSettled?.();
      throw new RpcRemoteError('The call was out of time.', 'timeout');
    }
    try {
      return await rpc.request(
        REMOTE_METHODS.invoke,
        {
          channel,
          args: this.withAnnouncedFields(channel, args),
          ...(surface === 'main' ? {} : { surface }),
          ...(installRefreshToken === undefined ? {} : { installRefreshToken }),
        },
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

  async coreCall(
    operation: string,
    version: number,
    params: unknown,
    options: { deadlineMs: number },
  ): Promise<CoreCallResult> {
    const left = this.timeLeft(options.deadlineMs);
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
    if (!rpc || left() <= 0) return OUT_OF_TIME;
    if (rpc.isClosed) throw closedWhileOpening();
    return (
      this.unservedCore(operation, version) ??
      this.gatedCore(
        rpc,
        REMOTE_METHODS.coreCall,
        { operation, version, params },
        left,
      )
    );
  }

  subscribeCore(
    operation: string,
    version: number,
    params: unknown,
    listener: CoreStreamListener,
  ): () => void {
    return this.coreStreams.subscribe(operation, version, params, listener);
  }

  private streamSession(rpc: RpcPeer): CoreStreamSession {
    return {
      subscribe: async (request, wanted) =>
        this.unservedCore(request.operation, request.version) ??
        this.gatedCore(
          rpc,
          REMOTE_METHODS.coreSubscribe,
          request,
          this.timeLeft(REMOTE_CORE_DEFAULT_DEADLINE_MS),
          wanted,
        ),
      unsubscribe: async (subscriptionKey) => {
        await rpc.request(
          REMOTE_METHODS.coreUnsubscribe,
          { subscriptionKey },
          { timeoutMs: REMOTE_CORE_DEFAULT_DEADLINE_MS },
        );
      },
    };
  }

  private timeLeft(
    deadlineMs: number,
  ): (now?: { monotonic: number; wall: number }) => number {
    const deadline = monotonicNow() + deadlineMs;
    const wallDeadline = this.scheduler.now() + deadlineMs;
    return (now = this.localClocks()) =>
      Math.min(deadline - now.monotonic, wallDeadline - now.wall);
  }

  private unservedCore(
    operation: string,
    version: number,
  ): CoreCallResult | undefined {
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
    return undefined;
  }

  private async gatedCore(
    rpc: RpcPeer,
    method: string,
    request: Omit<CoreCallParams, 'expiry'>,
    left: (now?: { monotonic: number; wall: number }) => number,
    wanted: () => boolean = () => true,
  ): Promise<CoreCallResult> {
    const stamp = ():
      | { expiry: { generation: number; at: number }; budget: number }
      | undefined => {
      const now = this.localClocks();
      const budget = left(now);
      const expiry = budget > 0 ? this.expiryNow(budget, now) : undefined;
      return expiry && { expiry, budget };
    };
    for (let attempt = 0; ; attempt += 1) {
      let stamped = stamp();
      for (let reads = 0; !stamped && reads < 2 && left() > 0; reads += 1) {
        this.refreshClock(rpc);
        await this.clockSettledWithin(rpc, method, left());
        stamped = stamp();
      }
      if (!stamped || !wanted()) return OUT_OF_TIME;
      const { expiry, budget } = stamped;
      const stampedOn = this.clockBase;
      let answer: CoreCallResult;
      try {
        answer = CoreCallResultSchema.parse(
          await rpc.request(
            method,
            { ...request, expiry },
            { timeoutMs: Math.ceil(budget) },
          ),
        );
      } catch (error) {
        if (error instanceof RpcClosedError)
          throw new RemoteTransportDisconnectedError(method);
        throw error;
      }
      if (
        !answer.ok &&
        answer.error.code === REMOTE_CORE_GATE_CODES.staleClock
      ) {
        if (this.clockBase?.generation === expiry.generation)
          this.clockBase = null;
        if (attempt === 0) continue;
      }
      if (
        !answer.ok &&
        answer.error.code === REMOTE_CORE_GATE_CODES.deliveryExpired &&
        this.clockBase === stampedOn
      )
        this.clockBase = null;
      return answer;
    }
  }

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
          if (parsed.success && !this.sleptSince(sent) && this.rpc === rpc)
            this.clockBase = this.baseFrom(parsed.data);
        },
        () => undefined,
      )
      .finally(() => {
        this.clockRefresh = null;
      });
  }

  private async clockSettledWithin(
    rpc: RpcPeer,
    method: string,
    ms: number,
  ): Promise<void> {
    await this.settledWithin(this.clockRefresh ?? Promise.resolve(), ms);
    if (rpc.isClosed) throw new RemoteTransportDisconnectedError(method);
  }

  private async settledWithin<T>(
    work: Promise<T>,
    ms: number,
  ): Promise<T | undefined> {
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

  private withAnnouncedFields(
    channel: string,
    args: readonly unknown[],
  ): readonly unknown[] {
    const features = this.helloValue?.features;
    const send =
      features?.chatSendSteerIntent === true
        ? args
        : withoutSendSteerIntent(channel, args);
    return features?.chatPluginBase === true ||
      features?.oneWindow !== undefined
      ? send
      : withoutPluginBase(channel, send);
  }

  private send(
    channel: string,
    requested: unknown[],
    surface: RemoteSurface,
  ): void {
    const args = this.withAnnouncedFields(channel, requested);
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
    const surfaces: readonly RemoteSurface[] =
      surface === undefined ? Array.from(this.listeners.keys()) : [surface];
    for (const target of surfaces) {
      const set = this.listeners.get(target)?.get(channel);
      if (!set) continue;
      for (const listener of Array.from(set)) {
        try {
          listener(...args);
        } catch (error) {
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
        else if (name === REMOTE_EVENTS.coreEvent)
          this.coreStreams.handleEvent(payload);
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
      rpc.close('closed');
      throw error;
    } finally {
      if (this.pendingRpc === rpc) this.pendingRpc = null;
    }
    this.helloValue = hello;
    this.clockBase =
      hello.clock && !this.sleptSince(helloSent)
        ? this.baseFrom(hello.clock)
        : null;
    this.rpc = rpc;
    this.attempt = 0;
    const reconnected = this.hadSession;
    this.hadSession = true;
    this.coreStreams.sessionOpened(this.streamSession(rpc));
    this.setStatus('connected', null);
    if (reconnected) this.options.onReconnected?.();
    return rpc;
  }

  private handleDropped(rpc: RpcPeer): void {
    if (this.rpc !== rpc) return;
    this.rpc = null;
    if (this.terminalError === null) this.coreStreams.sessionClosed();
    else this.coreStreams.end();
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

  private reconnect(): void {
    const generation = this.generation;
    void this.ensure().catch((error: unknown) => {
      if (generation === this.generation)
        this.observe(this.options.onReconnectError, error);
    });
  }

  private observe(
    hook: ((error: unknown) => void) | undefined,
    error: unknown,
  ): void {
    try {
      hook?.(error);
    } catch {}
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
    const delay = base / 2 + this.scheduler.random() * (base / 2);
    this.attempt += 1;
    this.retryTimer = this.scheduler.setTimeout(() => {
      this.retryTimer = null;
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
