import { lookup } from 'node:dns/promises';
import { connect, type Socket } from 'node:net';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import {
  TUNNEL_MAX_STREAMS,
  type TunnelOpenFailureCode,
} from '@canopy/protocol/remote-control';
import type { DialedConnection, LoopbackListenerOwner } from './listener-owner';
import type {
  TunnelOpenDecision,
  TunnelOpenHandler,
  TunnelOpenRequest,
} from './stream-mux';
import {
  loopbackCandidates,
  planDestination,
  type TunnelPolicyRefusal,
  type TunnelAddress,
  webPreviewControllerKind,
} from './tunnel-policy';

export interface TunnelDialerLimits {
  maxStreams: number;
  opensPerSecond: number;
  byteBudget: number;
  byteBudgetWindowMs: number;
  dialTimeoutMs: number;
}

export const DEFAULT_TUNNEL_DIALER_LIMITS: TunnelDialerLimits = {
  maxStreams: TUNNEL_MAX_STREAMS,
  opensPerSecond: 50,
  byteBudget: 2 * 1024 * 1024 * 1024,
  byteBudgetWindowMs: 60 * 60 * 1000,
  dialTimeoutMs: 10_000,
};

export interface TunnelDialerDeps {
  lookup(name: string): Promise<TunnelAddress[]>;
  connect(address: TunnelAddress, port: number): Socket;
  isReservedPort(port: number): boolean;
  listenerOwner(
    connection: DialedConnection,
    signal?: AbortSignal,
  ): Promise<LoopbackListenerOwner>;
  log(message: string, fields: Record<string, number | string>): void;
  now(): number;
}

export type TunnelDialerHostDeps = Partial<TunnelDialerDeps> &
  Pick<TunnelDialerDeps, 'isReservedPort' | 'listenerOwner'>;

export interface TunnelDialerOptions {
  kind: DeviceKind;
  isAuthorized(): boolean;
  allowed(): boolean;
  budget?: TunnelBudget;
  limits?: Partial<TunnelDialerLimits>;
  deps: TunnelDialerHostDeps;
  htmlServerPort?(port: number): 'own' | 'other' | null;
}

export class TunnelBudget {
  readonly limits: TunnelDialerLimits;
  streams = 0;
  private tokens: number;
  private tokensAt: number;
  private windowStart: number;
  private windowBytesValue = 0;

  constructor(
    limits: Partial<TunnelDialerLimits> = {},
    private readonly now: () => number = Date.now,
  ) {
    this.limits = { ...DEFAULT_TUNNEL_DIALER_LIMITS, ...limits };
    this.tokens = this.limits.opensPerSecond;
    this.tokensAt = now();
    this.windowStart = now();
  }

  get windowBytes(): number {
    this.roll();
    return this.windowBytesValue;
  }

  get exhausted(): boolean {
    return this.windowBytes >= this.limits.byteBudget;
  }

  addBytes(bytes: number): void {
    this.roll();
    this.windowBytesValue += bytes;
  }

  takeOpenToken(): boolean {
    const now = this.now();
    const rate = this.limits.opensPerSecond;
    this.tokens = Math.min(
      rate,
      this.tokens + ((now - this.tokensAt) / 1000) * rate,
    );
    this.tokensAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private roll(): void {
    const now = this.now();
    if (now - this.windowStart < this.limits.byteBudgetWindowMs) return;
    this.windowStart = now;
    this.windowBytesValue = 0;
  }
}

type RefusalReason =
  | 'closed'
  | 'not-preview-controller'
  | 'not-allowed'
  | 'not-authorized'
  | 'byte-budget'
  | 'open-rate'
  | 'stream-limit'
  | TunnelPolicyRefusal
  | 'reserved-port'
  | 'canopy-listener'
  | 'owner-unknown'
  | 'connect-refused'
  | 'connect-failed'
  | 'timeout'
  | 'cancelled';

class Refused extends Error {
  constructor(
    readonly code: TunnelOpenFailureCode,
    readonly reason: RefusalReason,
  ) {
    super(`Tunnel open refused: ${reason}`);
    this.name = 'Refused';
  }
}

type ConnectOutcome =
  | { kind: 'connected'; socket: Socket }
  | { kind: 'refused' | 'failed' | 'aborted' };

const BYTE_SAMPLE_MS = 1_000;

let localhostLookup: Promise<TunnelAddress[]> | null = null;

interface DialSlot {
  pending: Array<Promise<void>>;
}

const defaultDeps: Omit<TunnelDialerDeps, 'isReservedPort' | 'listenerOwner'> =
  {
    lookup: async (name) =>
      (await lookup(name, { all: true, order: 'verbatim' })).flatMap(
        (entry): TunnelAddress[] =>
          entry.family === 4 || entry.family === 6
            ? [{ address: entry.address, family: entry.family }]
            : [],
      ),
    connect: (address, port) =>
      connect({
        host: address.address,
        port,
        family: address.family,
        allowHalfOpen: true,
      }),
    log: () => undefined,
    now: () => Date.now(),
  };

export class TunnelDialer {
  readonly open: TunnelOpenHandler = (request, signal) =>
    this.serve(request, signal);

  private readonly limits: TunnelDialerLimits;
  private readonly deps: TunnelDialerDeps;
  private readonly budget: TunnelBudget;
  private readonly sockets = new Set<Socket>();
  private readonly counted = new WeakMap<Socket, number>();
  private dialing = 0;
  private closed = false;
  private readonly shutdown = new AbortController();
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private ownerLookupUnavailableLogged = false;
  private totalBytes = 0;
  private streamsOpened = 0;

  constructor(private readonly options: TunnelDialerOptions) {
    this.limits = { ...DEFAULT_TUNNEL_DIALER_LIMITS, ...options.limits };
    this.deps = { ...defaultDeps, ...options.deps };
    this.budget =
      options.budget ?? new TunnelBudget(options.limits, () => this.deps.now());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.abort();
    this.stopSampling();
    for (const socket of Array.from(this.sockets)) socket.destroy();
    if (this.streamsOpened > 0) {
      this.deps.log('Remote web preview session ended', {
        streams: this.streamsOpened,
        bytes: this.totalBytes,
      });
    }
  }

  private async serve(
    request: TunnelOpenRequest,
    signal: AbortSignal,
  ): Promise<TunnelOpenDecision> {
    try {
      this.admit(request);
      this.dialing += 1;
      this.budget.streams += 1;
      const release = (): void => {
        this.dialing -= 1;
        this.budget.streams -= 1;
      };
      const slot: DialSlot = { pending: [] };
      try {
        return await this.dial(request, signal, slot);
      } finally {
        if (slot.pending.length === 0) release();
        else void Promise.all(slot.pending).then(release);
      }
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (error.reason !== 'cancelled') {
        this.deps.log('Remote web preview stream refused', {
          port: request.port,
          code: error.code,
          reason: error.reason,
        });
      }
      return { ok: false, code: error.code };
    }
  }

  private admit(request: TunnelOpenRequest): void {
    if (this.closed) throw new Refused('unavailable', 'closed');
    if (!webPreviewControllerKind(this.options.kind))
      throw new Refused('policy', 'not-preview-controller');
    if (!this.options.isAuthorized())
      throw new Refused('unavailable', 'not-authorized');
    if (!this.options.allowed())
      throw new Refused('unavailable', 'not-allowed');
    if (this.budget.exhausted) throw new Refused('limit', 'byte-budget');
    if (!this.budget.takeOpenToken()) throw new Refused('limit', 'open-rate');
    if (this.budget.streams >= this.budget.limits.maxStreams)
      throw new Refused('limit', 'stream-limit');
    if (request.class !== 'loopback') throw new Refused('policy', 'lan-class');
    if (this.deps.isReservedPort(request.port))
      throw new Refused('policy', 'reserved-port');
    if (this.options.htmlServerPort?.(request.port) === 'other')
      throw new Refused('policy', 'canopy-listener');
  }

  private async dial(
    request: TunnelOpenRequest,
    cancelled: AbortSignal,
    slot: DialSlot,
  ): Promise<TunnelOpenDecision> {
    const timeout = AbortSignal.timeout(this.limits.dialTimeoutMs);
    const signal = AbortSignal.any([cancelled, timeout, this.shutdown.signal]);
    const stopped = (): Refused =>
      this.closed
        ? new Refused('unavailable', 'closed')
        : cancelled.aborted
          ? new Refused('unavailable', 'cancelled')
          : new Refused('unreachable', 'timeout');
    const candidates = await this.candidates(request, signal, stopped, slot);
    let sawRefusal = false;
    let socket: Socket | null = null;
    for (const candidate of candidates) {
      const outcome = await this.connectOnce(candidate, request.port, signal);
      if (outcome.kind === 'connected') {
        socket = outcome.socket;
        break;
      }
      if (outcome.kind === 'aborted') throw stopped();
      if (outcome.kind === 'refused') sawRefusal = true;
    }
    if (socket === null) {
      throw sawRefusal
        ? new Refused('refused', 'connect-refused')
        : new Refused('unreachable', 'connect-failed');
    }
    try {
      const connection = dialedConnection(socket, request.port);
      if (connection === null)
        throw new Refused('unreachable', 'connect-failed');
      if (
        this.options.htmlServerPort?.(request.port) !== 'own' ||
        connection.address !== '127.0.0.1'
      )
        await this.checkOwner(connection, signal, stopped, slot);
      if (socket.destroyed) throw new Refused('unreachable', 'connect-failed');
      if (this.closed) throw new Refused('unavailable', 'closed');
      if (!this.options.isAuthorized())
        throw new Refused('unavailable', 'not-authorized');
      if (!this.options.allowed())
        throw new Refused('unavailable', 'not-allowed');
      this.countBytes();
      if (this.budget.exhausted) throw new Refused('limit', 'byte-budget');
    } catch (error) {
      socket.destroy();
      throw error;
    }
    this.track(socket);
    return { ok: true, socket };
  }

  private async candidates(
    request: TunnelOpenRequest,
    signal: AbortSignal,
    stopped: () => Refused,
    slot: DialSlot,
  ): Promise<readonly TunnelAddress[]> {
    const plan = planDestination(request);
    if (plan.kind === 'refuse') throw new Refused('policy', plan.reason);
    if (plan.kind === 'dial') return plan.candidates;
    let answers: TunnelAddress[] = [];
    try {
      answers = await abortable(this.lookUpLocalhost(slot), signal);
    } catch {
      if (signal.aborted) throw stopped();
    }
    return loopbackCandidates(answers);
  }

  private lookUpLocalhost(slot: DialSlot): Promise<TunnelAddress[]> {
    let lookup = localhostLookup;
    if (lookup === null) {
      const started = this.deps.lookup('localhost');
      lookup = started;
      localhostLookup = started;
      const forget = (): void => {
        if (localhostLookup === started) localhostLookup = null;
      };
      started.then(forget, forget);
    }
    slot.pending.push(settled(lookup));
    return lookup;
  }

  private connectOnce(
    address: TunnelAddress,
    port: number,
    signal: AbortSignal,
  ): Promise<ConnectOutcome> {
    if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
    return new Promise((resolve) => {
      const socket = this.deps.connect(address, port);
      const settle = (outcome: ConnectOutcome): void => {
        signal.removeEventListener('abort', abort);
        socket.off('connect', connected);
        socket.off('error', failed);
        resolve(outcome);
      };
      const abort = (): void => {
        socket.destroy();
        settle({ kind: 'aborted' });
      };
      const connected = (): void => {
        socket.on('error', () => socket.destroy());
        settle({ kind: 'connected', socket });
      };
      const failed = (error: NodeJS.ErrnoException): void => {
        socket.destroy();
        settle({ kind: error.code === 'ECONNREFUSED' ? 'refused' : 'failed' });
      };
      signal.addEventListener('abort', abort, { once: true });
      socket.once('connect', connected);
      socket.once('error', failed);
    });
  }

  private async checkOwner(
    connection: DialedConnection,
    signal: AbortSignal,
    stopped: () => Refused,
    slot: DialSlot,
  ): Promise<void> {
    const { port } = connection;
    let owner: LoopbackListenerOwner;
    try {
      const lookup = this.deps.listenerOwner(connection, signal);
      slot.pending.push(settled(lookup));
      owner = await abortable(lookup, signal);
    } catch {
      if (signal.aborted) throw stopped();
      owner = 'unknown';
    }
    if (owner === 'canopy') throw new Refused('policy', 'canopy-listener');
    if (owner === 'unknown') throw new Refused('policy', 'owner-unknown');
    if (owner === 'unavailable' && !this.ownerLookupUnavailableLogged) {
      this.ownerLookupUnavailableLogged = true;
      this.deps.log(
        'Remote web preview cannot look up listener owners here; only reserved ports are refused',
        { port },
      );
    }
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    this.counted.set(socket, 0);
    this.streamsOpened += 1;
    this.budget.streams += 1;
    socket.once('close', () => {
      this.sample(socket);
      this.sockets.delete(socket);
      this.budget.streams -= 1;
      if (this.sockets.size === 0) this.stopSampling();
    });
    if (this.sampleTimer === null) {
      this.sampleTimer = setInterval(() => this.sampleAll(), BYTE_SAMPLE_MS);
      this.sampleTimer.unref?.();
    }
  }

  private stopSampling(): void {
    if (this.sampleTimer !== null) clearInterval(this.sampleTimer);
    this.sampleTimer = null;
  }

  private sample(socket: Socket): void {
    const total = socket.bytesRead + socket.bytesWritten;
    const added = total - (this.counted.get(socket) ?? total);
    this.counted.set(socket, total);
    if (added <= 0) return;
    this.budget.addBytes(added);
    this.totalBytes += added;
  }

  private countBytes(): void {
    for (const socket of Array.from(this.sockets)) this.sample(socket);
  }

  private sampleAll(): void {
    this.countBytes();
    if (!this.options.isAuthorized() || !this.options.allowed()) {
      this.deps.log('Remote web preview no longer allowed; streams reset', {
        streams: this.sockets.size,
      });
      for (const socket of Array.from(this.sockets)) socket.destroy();
      return;
    }
    if (!this.budget.exhausted) return;
    this.deps.log('Remote web preview byte budget reached; streams reset', {
      bytes: this.budget.windowBytes,
      streams: this.sockets.size,
    });
    for (const socket of Array.from(this.sockets)) socket.destroy();
  }
}

function dialedConnection(
  socket: Socket,
  port: number,
): DialedConnection | null {
  const { remoteAddress, localAddress, localPort } = socket;
  if (
    remoteAddress === undefined ||
    localAddress === undefined ||
    localPort === undefined
  )
    return null;
  return {
    address: remoteAddress,
    port,
    peerAddress: localAddress,
    peerPort: localPort,
  };
}

function settled(promise: Promise<unknown>): Promise<void> {
  return promise.then(
    () => undefined,
    () => undefined,
  );
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error('aborted'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error('failed'));
      },
    );
  });
}
