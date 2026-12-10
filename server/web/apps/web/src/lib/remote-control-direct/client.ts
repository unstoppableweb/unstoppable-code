/**
 * The tab side of direct Remote Control (CAN-5985). Gives each computer a
 * {@link BrowserRemoteIpcTransport} over the connection owner, so the portable
 * CanopyClient adapter runs unchanged in the browser.
 *
 * Calls are never replayed: when the owner goes away (logout, a leader tab
 * closing, a worker restart) every pending call rejects with
 * {@link RemoteTransportDisconnectedError}. Push subscriptions are kept and
 * sent again to the next owner, one per computer and channel however many
 * listeners share it.
 */
import {
  CoreCallResultSchema,
  REMOTE_METHODS,
  REMOTE_TRANSPORT_DISCONNECTED_CODE,
  RemoteTransportDisconnectedError,
  SecretRequestSettleResultSchema,
  type BrowserRemoteIpcTransport,
  type CoreCallResult,
  type RemoteOperationFailure,
  type RemoteSurface,
  type SecretRequestSettleParams,
  type SecretRequestSettleResult,
} from '@canopy/protocol/remote-control';
import {
  DIRECT_PROTOCOL_VERSION,
  DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
  DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
  OwnerMessageSchema,
  type DirectError,
  type DirectPort,
  type DirectState,
  type OwnerMessage,
  type PairTarget,
  type TabMessage,
} from './protocol';

/** The owner drops a tab it has not heard from in three of these. */
export const DIRECT_TAB_HEARTBEAT_MS = 10_000;
/**
 * How long a tab waits for a secret form's answer to settle. An owner from an
 * older deployment ignores the message, so the wait must end on its own; the
 * values are never sent again.
 */
export const DIRECT_SECRET_SETTLE_TIMEOUT_MS = 45_000;
export {
  DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
  DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
} from './protocol';

export class DirectControlError extends Error {
  readonly code: string | undefined;
  /** The host's curated advice, read by `readRemoteOperationFailure`. */
  readonly operationFailure: RemoteOperationFailure | undefined;
  /** `unknown`: the call may have run there (CAN-8921). */
  readonly outcome: DirectError['outcome'];
  constructor(error: DirectError) {
    super(error.message);
    this.name = error.name;
    this.code = error.code;
    this.operationFailure = error.operationFailure;
    this.outcome = error.outcome;
  }
}

interface Pending {
  channel: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface Subscription {
  deviceId: string;
  channel: string;
  surface: RemoteSurface;
  listeners: Set<(...args: unknown[]) => void>;
}

export interface DirectControlClient {
  getState(): DirectState | null;
  onState(listener: (state: DirectState) => void): () => void;
  /**
   * A computer's transport; `surface` names the computer-side surface
   * (default `main`; `app-advisor` for Orchestrator questions).
   */
  transport(
    deviceId: string,
    surface?: RemoteSurface,
  ): BrowserRemoteIpcTransport;
  /**
   * Core calls on a computer's session (CAN-8398 4b-1): whether its hello
   * listed an operation, and `core.call` for one it did.
   */
  core(deviceId: string): {
    lists(operation: string, version: number): Promise<boolean>;
    call(
      operation: string,
      version: number,
      params: unknown,
      options: { deadlineMs: number },
    ): Promise<CoreCallResult>;
  };
  /** Stores a file on the computer (`upload.put`); resolves its path there. */
  upload(
    deviceId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string>;
  /**
   * Whether this tab may send secret values: only when its handoff to the
   * connection owner stays in this context (a worker, or the leader tab).
   */
  sendsSecretsPrivately(): boolean;
  /**
   * Answers a waiting secret form on the computer
   * (`secret-request.settle`). Sent once, never queued or retried.
   */
  settleSecretRequest(
    deviceId: string,
    params: SecretRequestSettleParams,
  ): Promise<SecretRequestSettleResult>;
  /** Opens a control session; resolves once it is usable. */
  connect(deviceId: string): Promise<void>;
  /** Pairs this browser; `onCode` shows the code to compare, if any. */
  pair(target: PairTarget, onCode: (code: string) => void): Promise<void>;
  /** Forgets this browser's key for the account; it must pair again. */
  resetIdentity(): Promise<void>;
  setVisible(visible: boolean): void;
  /** Leaves the account: rejects pending calls and drops all state. */
  detach(): void;
}

export interface DirectControlClientOptions {
  port: DirectPort;
  accountKey: string;
  authGeneration: string;
  newId?: () => string;
}

/** The main surface is the default and is left off the message. */
function surfaceField(surface: RemoteSurface): { surface?: RemoteSurface } {
  return surface === 'main' ? {} : { surface };
}

function restoreError(error: DirectError, channel: string): Error {
  if (error.code === REMOTE_TRANSPORT_DISCONNECTED_CODE)
    return new RemoteTransportDisconnectedError(channel);
  return new DirectControlError(error);
}

export function createDirectControlClient(
  options: DirectControlClientOptions,
): DirectControlClient {
  const { port } = options;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const pending = new Map<string, Pending>();
  const codeListeners = new Map<string, (code: string) => void>();
  const subscriptions = new Map<string, Subscription>();
  const stateListeners = new Set<(state: DirectState) => void>();
  let state: DirectState | null = null;
  let detached = false;
  /** The visibility this tab last reported; an owner learns it anew on attach. */
  let visible: boolean | null = null;
  /**
   * Whether the current owner's `attached` advertised core calls; null until
   * it answers. Every owner answers attach, so a wait on it ends (4b-1).
   */
  let ownerCoreCalls: boolean | null = null;
  const attachWaiters = new Set<() => void>();
  function settleAttachWaiters(): void {
    for (const resolve of attachWaiters) resolve();
    attachWaiters.clear();
  }

  function post(message: TabMessage): void {
    if (!detached) port.postMessage(message);
  }

  function attach(): void {
    post({
      v: DIRECT_PROTOCOL_VERSION,
      type: 'attach',
      accountKey: options.accountKey,
      authGeneration: options.authGeneration,
    });
  }

  function rejectAll(): void {
    for (const [id, call] of pending) {
      pending.delete(id);
      codeListeners.delete(id);
      call.reject(new RemoteTransportDisconnectedError(call.channel));
    }
  }

  function resubscribe(): void {
    for (const [id, subscription] of subscriptions)
      post({
        v: DIRECT_PROTOCOL_VERSION,
        type: 'subscribe',
        id,
        deviceId: subscription.deviceId,
        channel: subscription.channel,
        ...surfaceField(subscription.surface),
      });
  }

  function handle(message: OwnerMessage): void {
    switch (message.type) {
      case 'attached':
        // A new owner knows nothing of calls the last one held.
        if (message.accountKey !== options.accountKey) return;
        ownerCoreCalls = message.coreCalls === true;
        settleAttachWaiters();
        rejectAll();
        resubscribe();
        if (visible !== null)
          post({ v: DIRECT_PROTOCOL_VERSION, type: 'visibility', visible });
        return;
      case 'state':
        state = message.state;
        for (const listener of stateListeners) listener(message.state);
        return;
      case 'result': {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        codeListeners.delete(message.id);
        call.resolve(message.value);
        return;
      }
      case 'error': {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        codeListeners.delete(message.id);
        call.reject(restoreError(message.error, call.channel));
        return;
      }
      case 'push': {
        const subscription = subscriptions.get(message.id);
        if (!subscription) return;
        for (const listener of [...subscription.listeners])
          listener(...message.args);
        return;
      }
      case 'pair-code':
        codeListeners.get(message.id)?.(message.code);
        return;
      case 'pong':
      case 'probe-result':
        return;
    }
  }

  const stopListening = port.onMessage((data) => {
    const parsed = OwnerMessageSchema.safeParse(data);
    if (parsed.success && !detached) handle(parsed.data);
  });
  const heartbeat = setInterval(
    () => post({ v: DIRECT_PROTOCOL_VERSION, type: 'ping' }),
    DIRECT_TAB_HEARTBEAT_MS,
  );
  attach();

  function request(
    channel: string,
    build: (id: string) => TabMessage,
    onCode?: (code: string) => void,
  ): Promise<unknown> {
    if (detached)
      return Promise.reject(new RemoteTransportDisconnectedError(channel));
    const id = newId();
    return new Promise((resolve, reject) => {
      pending.set(id, { channel, resolve, reject });
      if (onCode) codeListeners.set(id, onCode);
      post(build(id));
    });
  }

  function subscriptionFor(
    deviceId: string,
    channel: string,
    surface: RemoteSurface,
  ): string {
    for (const [id, subscription] of subscriptions)
      if (
        subscription.deviceId === deviceId &&
        subscription.channel === channel &&
        subscription.surface === surface
      )
        return id;
    const id = newId();
    subscriptions.set(id, {
      deviceId,
      channel,
      surface,
      listeners: new Set(),
    });
    post({
      v: DIRECT_PROTOCOL_VERSION,
      type: 'subscribe',
      id,
      deviceId,
      channel,
      ...surfaceField(surface),
    });
    return id;
  }

  const transports = new Map<string, BrowserRemoteIpcTransport>();

  return {
    getState: () => state,
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    transport(deviceId, surface = 'main') {
      const key = `${deviceId}|${surface}`;
      const existing = transports.get(key);
      if (existing) return existing;
      const invoke = (
        channel: string,
        args: readonly unknown[],
        installRefreshToken?: string,
      ): Promise<unknown> =>
        request(channel, (id) => ({
          v: DIRECT_PROTOCOL_VERSION,
          type: 'invoke',
          id,
          deviceId,
          channel,
          args: [...args],
          ...surfaceField(surface),
          ...(installRefreshToken === undefined ? {} : { installRefreshToken }),
        }));
      const transport: BrowserRemoteIpcTransport = {
        invoke: (channel, ...args) => invoke(channel, args),
        invokeWithInstallRefreshToken: invoke,
        send: (channel, ...args) =>
          post({
            v: DIRECT_PROTOCOL_VERSION,
            type: 'send',
            deviceId,
            channel,
            args,
            ...surfaceField(surface),
          }),
        on(channel, listener) {
          const id = subscriptionFor(deviceId, channel, surface);
          const subscription = subscriptions.get(id);
          subscription?.listeners.add(listener);
          let removed = false;
          return () => {
            if (removed) return;
            removed = true;
            const current = subscriptions.get(id);
            if (!current) return;
            current.listeners.delete(listener);
            if (current.listeners.size > 0) return;
            subscriptions.delete(id);
            post({ v: DIRECT_PROTOCOL_VERSION, type: 'unsubscribe', id });
          };
        },
      };
      transports.set(key, transport);
      return transport;
    },
    core: (deviceId) => ({
      lists: async (operation, version) => {
        if (ownerCoreCalls === null && !detached)
          await new Promise<void>((resolve) => attachWaiters.add(resolve));
        // An owner that didn't advertise core calls keeps the channel.
        if (ownerCoreCalls !== true) return false;
        return (
          (await request(REMOTE_METHODS.coreCall, (id) => ({
            v: DIRECT_PROTOCOL_VERSION,
            type: 'core-lists',
            id,
            deviceId,
            operation,
            version,
          }))) === true
        );
      },
      call: async (operation, version, params, { deadlineMs }) =>
        CoreCallResultSchema.parse(
          await request(REMOTE_METHODS.coreCall, (id) => ({
            v: DIRECT_PROTOCOL_VERSION,
            type: 'core-call',
            id,
            deviceId,
            operation,
            version,
            params,
            deadlineMs,
          })),
        ),
    }),
    upload: async (deviceId, fileName, bytes) => {
      // The message carries an ArrayBuffer-backed view: reuse the buffer
      // when it is one, copy a shared one.
      const owned =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : new Uint8Array(bytes);
      const path = await request('upload.put', (id) => ({
        v: DIRECT_PROTOCOL_VERSION,
        type: 'upload',
        id,
        deviceId,
        fileName,
        bytes: owned,
      }));
      if (typeof path !== 'string')
        throw new Error('The computer did not store the file.');
      return path;
    },
    sendsSecretsPrivately: () => !detached && port.sendsPrivately(),
    settleSecretRequest: async (deviceId, params) => {
      const channel = REMOTE_METHODS.secretRequestSettle;
      if (detached) throw new RemoteTransportDisconnectedError(channel);
      // Checked before anything leaves this tab: a follower tab's handoff
      // is readable by every same-origin tab.
      if (!port.sendsPrivately())
        throw new DirectControlError({
          name: 'DirectControlError',
          message: DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
          code: DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
          outcome: 'not_run',
        });
      const id = newId();
      const value = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          post({ v: DIRECT_PROTOCOL_VERSION, type: 'cancel', id });
          reject(new RemoteTransportDisconnectedError(channel));
        }, DIRECT_SECRET_SETTLE_TIMEOUT_MS);
        pending.set(id, {
          channel,
          resolve: (result) => {
            clearTimeout(timer);
            resolve(result);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        post({
          v: DIRECT_PROTOCOL_VERSION,
          type: 'secret-request-settle',
          id,
          deviceId,
          params,
        });
      });
      return SecretRequestSettleResultSchema.parse(value);
    },
    connect: async (deviceId) => {
      await request('remote-control:connect', (id) => ({
        v: DIRECT_PROTOCOL_VERSION,
        type: 'connect',
        id,
        deviceId,
      }));
    },
    pair: async (target, onCode) => {
      await request(
        'remote-control:pair',
        (id) => ({ v: DIRECT_PROTOCOL_VERSION, type: 'pair', id, target }),
        onCode,
      );
    },
    resetIdentity: async () => {
      await request('remote-control:reset-identity', (id) => ({
        v: DIRECT_PROTOCOL_VERSION,
        type: 'reset-identity',
        id,
      }));
    },
    setVisible(next) {
      visible = next;
      post({ v: DIRECT_PROTOCOL_VERSION, type: 'visibility', visible: next });
    },
    detach() {
      if (detached) return;
      post({ v: DIRECT_PROTOCOL_VERSION, type: 'detach' });
      detached = true;
      clearInterval(heartbeat);
      stopListening();
      rejectAll();
      settleAttachWaiters();
      subscriptions.clear();
      stateListeners.clear();
      transports.clear();
      state = null;
      port.close();
    },
  };
}
