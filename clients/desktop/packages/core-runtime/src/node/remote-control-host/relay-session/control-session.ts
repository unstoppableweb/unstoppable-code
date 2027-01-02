import {
  CoreCallParamsSchema,
  CoreSubscribeParamsSchema,
  CoreUnsubscribeParamsSchema,
  HelloParamsSchema,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  RemoteControllerRefusedError,
  RemoteProtocolMismatchError,
  UnknownRemoteMethodError,
  type CoreCallResult,
  type HelloResult,
  type RemoteFilesOnlyFeature,
  type RemoteSessionEndReason,
} from '@canopy/protocol/remote-control';
import { RpcPeer, type SecureSession } from '@canopy/remote-session';
import { canopyStreamBufferExhaustedError } from '../../../runtime/errors';
import { SessionClock, type HostClocks } from '../session-clock';
import {
  asCoreCallFailure,
  asRelayedEnd,
  coreCallFailure,
  gateRelayCoreCall,
} from './core-call';
import {
  negotiateRelayHello,
  relayHostHello,
  type RelayHostInfo,
} from './hello';

interface RelayCallOptions {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
}

export interface RelayDeviceSession<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
> {
  query(
    operation: Read,
    params: unknown,
    options?: RelayCallOptions,
  ): Promise<unknown>;
  instruct(
    operation: Instruction,
    params: unknown,
    options?: RelayCallOptions,
  ): Promise<unknown>;
  openStream(
    operation: Stream,
    params: unknown,
    onFrame: (frame: unknown, access?: AbortSignal) => void,
    options?: RelayCallOptions,
  ): Promise<{ close(): void }>;
  close(): void;
}

export interface RelayDevices<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
> {
  open(
    device: { readonly deviceId: string; readonly publicKey: string },
    onEnd: () => void,
  ): Promise<RelayDeviceSession<Read, Instruction, Stream>>;
}

export interface RelayControlOptions<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
> {
  readonly devices: RelayDevices<Read, Instruction, Stream>;
  readonly served: readonly Read[];
  readonly instructions?: readonly Instruction[];
  readonly streams?: readonly Stream[];
  readonly hostInfo: RelayHostInfo;
  readonly projects: (device: {
    readonly deviceId: string;
    readonly publicKey: string;
  }) => Promise<RemoteFilesOnlyFeature['projects']>;
  readonly unpaired: (device: {
    readonly deviceId: string;
    readonly publicKey: string;
  }) => Promise<boolean>;
  readonly serving: () => Promise<boolean>;
  readonly clocks?: HostClocks;
}

const MAX_RELAY_SUBSCRIPTIONS = 8;
const MAX_WAITING_STREAM_FRAMES = 128;

const isEndFrame = (frame: unknown): boolean =>
  typeof frame === 'object' &&
  frame !== null &&
  Reflect.get(frame, 'kind') === 'end';

const streamFullFrame = (last: unknown): unknown => ({
  kind: 'end',
  cursor:
    typeof last === 'object' && last !== null && 'cursor' in last
      ? last.cursor
      : undefined,
  outcome: 'error',
  error: canopyStreamBufferExhaustedError().payload,
});

type RelayServed<Read extends string, Instruction extends string> =
  | { readonly kind: 'query'; readonly operation: Read }
  | { readonly kind: 'instruction'; readonly operation: Instruction };

export class RelayControlSession<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
> {
  readonly rpc: RpcPeer;
  readonly deviceId: string;
  private readonly publicKey: string;
  private readonly clock: SessionClock;
  private readonly calls = new AbortController();
  private readonly device: Promise<RelayDeviceSession<
    Read,
    Instruction,
    Stream
  > | null>;
  private readonly subscriptions = new Map<string, () => void>();
  private ending: Promise<void> | null = null;
  private disconnected = false;
  private greeted = false;
  private compatible = false;
  private expiries = false;

  constructor(
    session: SecureSession,
    private readonly options: RelayControlOptions<Read, Instruction, Stream>,
    onClosed: () => void,
  ) {
    this.deviceId = session.peerDeviceId;
    this.publicKey = session.handshake.peerPublicKey;
    this.clock = new SessionClock(options.clocks);
    this.rpc = new RpcPeer(session, {
      onEvent: (): void => undefined,
      onRequest: (method, params): Promise<unknown> =>
        this.answer(method, params),
    });
    this.rpc.onClose(() => {
      void this.end(null);
      onClosed();
    });
    this.device = options.devices
      .open({ deviceId: this.deviceId, publicKey: this.publicKey }, () =>
        this.endedByDaemon(),
      )
      .then(
        (device) => {
          if (this.ending === null) return device;
          device.close();
          return null;
        },
        () => {
          void this.end(null);
          return null;
        },
      );
  }

  end(reason: RemoteSessionEndReason | null): Promise<void> {
    if (this.ending !== null) {
      if (reason === 'disconnected') this.disconnected = true;
      return this.ending;
    }
    this.calls.abort();
    this.closeSubscriptions();
    void this.device.then((device) => device?.close());
    if (reason === null || this.rpc.isClosed) {
      this.ending = Promise.resolve();
      this.rpc.close('closed');
      return this.ending;
    }
    this.rpc.session.endSends();
    this.ending = this.sendEnding(reason);
    return this.ending;
  }

  private async sendEnding(reason: RemoteSessionEndReason): Promise<void> {
    let ending: RemoteSessionEndReason | null = reason;
    if (
      reason === 'revoked' &&
      !(await this.options
        .unpaired({ deviceId: this.deviceId, publicKey: this.publicKey })
        .catch(() => false))
    )
      ending = this.disconnected ? 'disconnected' : null;
    if (ending === null) {
      this.rpc.close('closed');
      return;
    }
    const queued = this.rpc.session.sendFinal({
      kind: 'event',
      name: REMOTE_EVENTS.ended,
      payload: { reason: ending },
    });
    if (queued.accepted) await queued.sent.catch(() => undefined);
    this.rpc.close(ending === 'revoked' ? 'revoked' : 'closed');
  }

  private endedByDaemon(): void {
    this.calls.abort();
    this.closeSubscriptions();
    queueMicrotask(() => void this.end('revoked'));
  }

  private async answer(method: string, params: unknown): Promise<unknown> {
    await this.requireServing();
    try {
      return await this.serve(method, params);
    } finally {
      await this.requireServing();
    }
  }

  private async requireServing(): Promise<void> {
    if (!(await this.options.serving()))
      throw new Error('This session has ended.');
  }

  private async serve(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case REMOTE_METHODS.hello:
        return this.hello(params);
      case REMOTE_METHODS.coreCall:
        return this.coreCall(params);
      case REMOTE_METHODS.coreSubscribe:
        return this.coreSubscribe(params);
      case REMOTE_METHODS.coreUnsubscribe:
        return this.coreUnsubscribe(params);
      case REMOTE_METHODS.sessionClock:
        this.requireCompatible(method);
        return this.clock.read();
      default:
        throw new UnknownRemoteMethodError(method);
    }
  }

  private async hello(params: unknown): Promise<HelloResult> {
    const parsed = HelloParamsSchema.safeParse(params);
    if (!parsed.success) throw this.mismatch();
    const decision = negotiateRelayHello(parsed.data);
    if (decision.outcome === 'refused')
      throw new RemoteControllerRefusedError(decision.reason);
    this.greeted = true;
    this.compatible = decision.outcome === 'compatible';
    this.expiries = this.compatible && parsed.data.expiries === true;
    const hello = relayHostHello(this.options.hostInfo);
    if (!this.compatible) return hello;
    const projects = await this.options.projects({
      deviceId: this.deviceId,
      publicKey: this.publicKey,
    });
    return {
      ...hello,
      coreOperations: Object.fromEntries(
        [
          ...this.options.served,
          ...(this.options.instructions ?? []),
          ...(this.options.streams ?? []),
        ].map((operation) => [operation, 1]),
      ),
      clock: this.clock.read(),
      features: {
        controllerProfiles: true,
        pairingProof: true,
        hostedDelegation: false,
        filesOnly: { projects },
      },
    };
  }

  private async coreCall(params: unknown): Promise<CoreCallResult> {
    this.requireCompatible(REMOTE_METHODS.coreCall);
    const request = CoreCallParamsSchema.parse(params);
    const gate = gateRelayCoreCall(request, this.expiries, this.clock);
    if ('ok' in gate) return gate;
    const served =
      request.version === 1 ? this.servedOperation(request.operation) : null;
    if (served === null)
      return coreCallFailure(
        'capability_unavailable',
        `This computer does not serve ${request.operation} version ${request.version}.`,
      );
    const device = this.ending === null ? await this.device : null;
    if (device === null || this.ending !== null || this.calls.signal.aborted)
      return coreCallFailure('unavailable', 'This session has ended.');
    const options = { signal: this.calls.signal, deadlineAt: gate.deadlineAt };
    try {
      if (served.kind === 'query')
        return {
          ok: true,
          result: await device.query(served.operation, request.params, options),
        };
      return {
        ok: true,
        result: await device.instruct(
          served.operation,
          request.params,
          options,
        ),
      };
    } catch (error) {
      return asCoreCallFailure(error);
    }
  }

  private servedOperation(
    operation: string,
  ): RelayServed<Read, Instruction> | null {
    const read = this.options.served.find((served) => served === operation);
    if (read !== undefined) return { kind: 'query', operation: read };
    const instruction = this.options.instructions?.find(
      (served) => served === operation,
    );
    return instruction === undefined
      ? null
      : { kind: 'instruction', operation: instruction };
  }

  private async coreSubscribe(params: unknown): Promise<CoreCallResult> {
    this.requireCompatible(REMOTE_METHODS.coreSubscribe);
    const request = CoreSubscribeParamsSchema.parse(params);
    const gate = gateRelayCoreCall(request, this.expiries, this.clock);
    if ('ok' in gate) return gate;
    const operation =
      request.version === 1
        ? this.options.streams?.find((served) => served === request.operation)
        : undefined;
    if (operation === undefined)
      return coreCallFailure(
        'capability_unavailable',
        `This computer does not stream ${request.operation} version ${request.version}.`,
      );
    const { subscriptionKey } = request;
    if (this.subscriptions.has(subscriptionKey))
      return coreCallFailure(
        'already_exists',
        'A stream with this key is already open.',
      );
    if (this.subscriptions.size >= MAX_RELAY_SUBSCRIPTIONS)
      return coreCallFailure(
        'resource_exhausted',
        'Too many streams are open on this computer.',
      );
    let cancelled = false;
    let ended = false;
    const opening = new AbortController();
    let entry = (): void => {
      cancelled = true;
      opening.abort();
    };
    const release = (): void => {
      if (this.subscriptions.get(subscriptionKey) === entry)
        this.subscriptions.delete(subscriptionKey);
    };
    this.subscriptions.set(subscriptionKey, entry);
    let sends: Promise<void> = Promise.resolve();
    const send = async (
      frame: unknown,
      access?: AbortSignal,
    ): Promise<void> => {
      await this.requireServing();
      if (this.subscriptions.get(subscriptionKey) !== entry) return;
      const isEnd = isEndFrame(frame);
      const isQueued = this.rpc.notify(
        REMOTE_EVENTS.coreEvent,
        { subscriptionKey, frame },
        isEnd ? undefined : access,
      );
      if (!isQueued) return this.end(null);
      if (isEnd) release();
    };
    let waiting = 0;
    let last: unknown;
    const queue = (frame: unknown, access?: AbortSignal): void => {
      waiting += 1;
      last = frame;
      sends = sends
        .then(() => send(frame, access))
        .catch(() => this.end(null))
        .finally(() => {
          waiting -= 1;
        });
    };
    const receive = (frame: unknown, access?: AbortSignal): void => {
      if (ended) return;
      ended = isEndFrame(frame);
      if (ended) frame = asRelayedEnd(frame);
      if (ended || waiting < MAX_WAITING_STREAM_FRAMES) {
        queue(frame, access);
        return;
      }
      ended = true;
      queue(streamFullFrame(last));
      entry();
    };
    try {
      const device = this.ending === null ? await this.device : null;
      if (
        device === null ||
        this.ending !== null ||
        this.calls.signal.aborted
      ) {
        release();
        return coreCallFailure('unavailable', 'This session has ended.');
      }
      if (cancelled) return { ok: true, result: null };
      const opened = await device.openStream(
        operation,
        request.params,
        receive,
        { signal: opening.signal, deadlineAt: gate.deadlineAt },
      );
      if (ended) {
        opened.close();
        await sends;
      }
      if (this.ending !== null || this.calls.signal.aborted) {
        if (!ended) opened.close();
        release();
        return coreCallFailure('unavailable', 'This session has ended.');
      }
      if (cancelled || ended) {
        if (!ended) opened.close();
        release();
        return { ok: true, result: null };
      }
      const close = (): void => opened.close();
      entry = close;
      this.subscriptions.set(subscriptionKey, close);
      return { ok: true, result: null };
    } catch (error) {
      release();
      if (cancelled) return { ok: true, result: null };
      return asCoreCallFailure(error);
    }
  }

  private coreUnsubscribe(params: unknown): { closed: true } {
    this.requireCompatible(REMOTE_METHODS.coreUnsubscribe);
    const { subscriptionKey } = CoreUnsubscribeParamsSchema.parse(params);
    const close = this.subscriptions.get(subscriptionKey);
    this.subscriptions.delete(subscriptionKey);
    close?.();
    return { closed: true };
  }

  private closeSubscriptions(): void {
    const open = Array.from(this.subscriptions.values());
    this.subscriptions.clear();
    for (const close of open) close();
  }

  private requireCompatible(method: string): void {
    if (!this.greeted) throw this.mismatch();
    if (!this.compatible)
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
  }

  private mismatch(): RemoteProtocolMismatchError {
    return new RemoteProtocolMismatchError(
      `Reload this page, or update ${this.options.hostInfo.name}, to connect.`,
    );
  }
}
