import type {
  DiscordGatewayLease,
  DiscordGatewaySessionStore,
  DiscordGatewayState,
} from './session-store';

const OP = {
  dispatch: 0,
  heartbeat: 1,
  identify: 2,
  resume: 6,
  reconnect: 7,
  invalidSession: 9,
  hello: 10,
  heartbeatAck: 11,
} as const;

const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  4004, 4010, 4011, 4012, 4013, 4014,
]);
const FRESH_SESSION_CLOSE_CODES: ReadonlySet<number> = new Set([4007, 4009]);

export const DISCORD_RESUMABLE_CLOSE_CODE = 4900;

export const DISCORD_GATEWAY_LEASE_MS = 45_000;
export const DISCORD_GATEWAY_LEASE_RENEW_MS = 15_000;
export const DISCORD_GATEWAY_SEQUENCE_SAVE_MS = 5_000;
const RECONNECT_BACKOFF_MAX_MS = 60_000;
export const DISCORD_GATEWAY_EVENT_RETRIES_MAX = 5;

export function isDiscordGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname;
    return (
      url.protocol === 'wss:' &&
      url.username === '' &&
      url.password === '' &&
      (host === 'discord.gg' ||
        host.endsWith('.discord.gg') ||
        host === 'discord.com' ||
        host.endsWith('.discord.com'))
    );
  } catch {
    return false;
  }
}

export interface DiscordGatewaySocket {
  send(data: string): void;
  close(code: number): void;
}

export interface DiscordGatewaySocketHandlers {
  onMessage(data: string): void;
  onClose(code: number): void;
}

export type DiscordGatewayConnect = (
  url: string,
  handlers: DiscordGatewaySocketHandlers,
) => DiscordGatewaySocket;

export interface DiscordGatewayEvent {
  readonly name: string;
  readonly data: unknown;
  readonly botUserId: string;
}

export type DiscordGatewayHandler = (event: DiscordGatewayEvent) => Promise<{
  readonly outcome: 'done' | 'retry';
  readonly important: boolean;
}>;

export interface DiscordGatewayLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface DiscordGatewayOptions {
  readonly token: string;
  readonly intents: number;
  readonly botUserId: string;
  readonly gatewayUrl: () => Promise<string>;
  readonly connect: DiscordGatewayConnect;
  readonly store: DiscordGatewaySessionStore;
  readonly holder: string;
  readonly handle: DiscordGatewayHandler;
  readonly logger: DiscordGatewayLogger;
  readonly random?: () => number;
}

type Timer = ReturnType<typeof setTimeout>;

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

function withVersion(url: string): string {
  const base = url.replace(/\/+$/, '');
  return `${base}/?v=10&encoding=json`;
}

export class DiscordGatewayClient {
  private readonly options: DiscordGatewayOptions;
  private readonly random: () => number;
  private stopped = false;
  private leased = false;
  private state: DiscordGatewayState | null = null;
  private handledSeq: number | null = null;
  private receivedSeq: number | null = null;
  private savedSeq: number | null = null;
  private botUserId: string;
  private socket: DiscordGatewaySocket | null = null;
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  private heartbeatTimer: Timer | null = null;
  private heartbeatAcked = true;
  private leaseTimer: Timer | null = null;
  private saveTimer: Timer | null = null;
  private reconnectTimer: Timer | null = null;
  private failures = 0;
  private fatal = false;
  private leaseRenewedAt = 0;
  private retrySeq: number | null = null;
  private retryCount = 0;

  constructor(options: DiscordGatewayOptions) {
    this.options = options;
    this.botUserId = options.botUserId;
    this.random = options.random ?? Math.random;
  }

  get isFatal(): boolean {
    return this.fatal;
  }

  get handledSequence(): number | null {
    return this.handledSeq;
  }

  async start(): Promise<void> {
    while (!this.stopped && !this.leased) {
      let lease: DiscordGatewayLease;
      try {
        lease = await this.options.store.acquire(
          this.options.holder,
          DISCORD_GATEWAY_LEASE_MS,
        );
      } catch (error) {
        this.options.logger.warn('discord_gateway.lease_failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        lease = { acquired: false };
      }
      if (lease.acquired) {
        this.leased = true;
        this.leaseRenewedAt = Date.now();
        this.state =
          lease.state !== null && isDiscordGatewayUrl(lease.state.resumeUrl)
            ? lease.state
            : null;
        this.handledSeq = lease.state?.sequence ?? null;
        this.savedSeq = this.handledSeq;
        this.receivedSeq = this.handledSeq;
        break;
      }
      this.options.logger.info('discord_gateway.lease_waiting', {});
      await this.sleep(DISCORD_GATEWAY_LEASE_RENEW_MS);
    }
    if (this.stopped) return;
    this.scheduleLeaseRenewal();
    await this.connect();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer('heartbeatTimer');
    this.clearTimer('leaseTimer');
    this.clearTimer('saveTimer');
    this.clearTimer('reconnectTimer');
    await this.queue.catch(() => undefined);
    this.generation += 1;
    this.socket?.close(DISCORD_RESUMABLE_CLOSE_CODE);
    this.socket = null;
    if (this.leased) {
      await this.saveSequence().catch(() => undefined);
      await this.options.store
        .release(this.options.holder)
        .catch(() => undefined);
      this.leased = false;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  private clearTimer(
    name: 'heartbeatTimer' | 'leaseTimer' | 'saveTimer' | 'reconnectTimer',
  ): void {
    const timer = this[name];
    if (timer !== null) clearTimeout(timer);
    this[name] = null;
  }

  private scheduleLeaseRenewal(): void {
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      void this.renewLease();
    }, DISCORD_GATEWAY_LEASE_RENEW_MS);
  }

  private async renewLease(): Promise<void> {
    if (this.stopped) return;
    let renewed: boolean;
    try {
      renewed = await this.options.store.renew(
        this.options.holder,
        DISCORD_GATEWAY_LEASE_MS,
      );
      if (renewed) this.leaseRenewedAt = Date.now();
    } catch {
      renewed = Date.now() - this.leaseRenewedAt < DISCORD_GATEWAY_LEASE_MS;
    }
    if (this.stopped) return;
    if (!renewed) {
      this.loseLease();
      return;
    }
    this.scheduleLeaseRenewal();
  }

  private loseLease(): void {
    if (!this.leased || this.stopped) return;
    this.options.logger.warn('discord_gateway.lease_lost', {});
    this.leased = false;
    this.generation += 1;
    this.clearTimer('heartbeatTimer');
    this.clearTimer('leaseTimer');
    this.clearTimer('reconnectTimer');
    this.socket?.close(DISCORD_RESUMABLE_CLOSE_CODE);
    this.socket = null;
    void this.start();
  }

  private async connect(): Promise<void> {
    if (this.stopped || !this.leased) return;
    if (this.state !== null && !isDiscordGatewayUrl(this.state.resumeUrl)) {
      this.options.logger.warn('discord_gateway.resume_url_refused', {});
      this.state = null;
    }
    let url: string;
    try {
      url =
        this.state === null
          ? await this.options.gatewayUrl()
          : this.state.resumeUrl;
    } catch {
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;
    const generation = ++this.generation;
    this.heartbeatAcked = true;
    this.socket = this.options.connect(withVersion(url), {
      onMessage: (data) => this.onMessage(generation, data),
      onClose: (code) => this.onClose(generation, code),
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.fatal) return;
    this.failures += 1;
    const ceiling = Math.min(
      RECONNECT_BACKOFF_MAX_MS,
      1_000 * 2 ** Math.min(this.failures - 1, 6),
    );
    const delay = Math.round(ceiling * (0.5 + this.random() / 2));
    this.clearTimer('reconnectTimer');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private send(payload: unknown): void {
    this.socket?.send(JSON.stringify(payload));
  }

  private sendHeartbeat(): void {
    this.send({ op: OP.heartbeat, d: this.receivedSeq });
  }

  private identify(): void {
    this.send({
      op: OP.identify,
      d: {
        token: this.options.token,
        intents: this.options.intents,
        properties: { os: 'linux', browser: 'canopy', device: 'canopy' },
      },
    });
  }

  private resume(state: DiscordGatewayState): void {
    this.send({
      op: OP.resume,
      d: {
        token: this.options.token,
        session_id: state.sessionId,
        seq: this.handledSeq,
      },
    });
  }

  private startHeartbeat(intervalMs: number): void {
    this.clearTimer('heartbeatTimer');
    const beat = (delay: number): void => {
      this.heartbeatTimer = setTimeout(() => {
        if (!this.heartbeatAcked) {
          this.options.logger.warn('discord_gateway.zombie', {});
          this.dropConnection();
          return;
        }
        this.heartbeatAcked = false;
        this.sendHeartbeat();
        beat(intervalMs);
      }, delay);
    };
    beat(Math.round(intervalMs * this.random()));
  }

  private dropConnection(): void {
    this.generation += 1;
    this.clearTimer('heartbeatTimer');
    this.socket?.close(DISCORD_RESUMABLE_CLOSE_CODE);
    this.socket = null;
    this.scheduleReconnect();
  }

  private onMessage(generation: number, raw: string): void {
    if (generation !== this.generation || this.stopped) return;
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const op = field(payload, 'op');
    const data = field(payload, 'd');
    switch (op) {
      case OP.hello: {
        const interval = field(data, 'heartbeat_interval');
        this.startHeartbeat(typeof interval === 'number' ? interval : 41_250);
        if (this.state === null) this.identify();
        else this.resume(this.state);
        return;
      }
      case OP.heartbeat:
        this.sendHeartbeat();
        return;
      case OP.heartbeatAck:
        this.heartbeatAcked = true;
        return;
      case OP.reconnect:
        this.dropConnection();
        return;
      case OP.invalidSession: {
        if (data !== true) {
          this.options.logger.warn('discord_gateway.session_invalid', {});
          this.state = null;
          this.handledSeq = null;
          this.receivedSeq = null;
          void this.options.store
            .save(this.options.holder, null)
            .catch(() => undefined);
        }
        this.dropConnection();
        return;
      }
      case OP.dispatch:
        this.onDispatch(generation, payload);
        return;
      default:
        return;
    }
  }

  private onDispatch(generation: number, payload: unknown): void {
    const seq = field(payload, 's');
    const name = field(payload, 't');
    const data = field(payload, 'd');
    if (typeof seq === 'number') this.receivedSeq = seq;
    if (typeof name !== 'string') return;
    if (name === 'READY') {
      const sessionId = field(data, 'session_id');
      const resumeUrl = field(data, 'resume_gateway_url');
      const userId = field(field(data, 'user'), 'id');
      if (typeof userId === 'string') this.botUserId = userId;
      if (
        typeof sessionId === 'string' &&
        typeof resumeUrl === 'string' &&
        isDiscordGatewayUrl(resumeUrl)
      ) {
        this.state = {
          sessionId,
          resumeUrl,
          sequence: typeof seq === 'number' ? seq : null,
        };
      }
      this.options.logger.info('discord_gateway.ready', {});
    }
    if (name === 'RESUMED')
      this.options.logger.info('discord_gateway.resumed', {});
    this.queue = this.queue.then(async () => {
      if (generation !== this.generation || this.stopped) return;
      const result = await this.options
        .handle({ name, data, botUserId: this.botUserId })
        .catch(() => ({ outcome: 'retry', important: true }) as const);
      if (generation !== this.generation) return;
      if (result.outcome === 'retry') {
        const attempts =
          typeof seq === 'number' && this.retrySeq === seq
            ? this.retryCount + 1
            : 1;
        this.retrySeq = typeof seq === 'number' ? seq : null;
        this.retryCount = attempts;
        if (attempts < DISCORD_GATEWAY_EVENT_RETRIES_MAX) {
          this.options.logger.warn('discord_gateway.handler_retry', {
            event: name,
            attempt: attempts,
          });
          if (name === 'READY') {
            this.state = null;
            this.handledSeq = null;
            this.receivedSeq = null;
          }
          this.dropConnection();
          return;
        }
        this.options.logger.error('discord_gateway.event_skipped', {
          event: name,
          attempts,
        });
      }
      this.retrySeq = null;
      this.retryCount = 0;
      this.failures = 0;
      if (typeof seq === 'number') this.handledSeq = seq;
      if (result.important || name === 'READY') await this.saveSequence();
      else this.scheduleSequenceSave();
    });
  }

  private scheduleSequenceSave(): void {
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveSequence();
    }, DISCORD_GATEWAY_SEQUENCE_SAVE_MS);
  }

  private async saveSequence(): Promise<void> {
    if (this.state === null || !this.leased) return;
    if (this.savedSeq === this.handledSeq && this.state.sequence !== null)
      return;
    const state: DiscordGatewayState = {
      ...this.state,
      sequence: this.handledSeq,
    };
    try {
      const saved = await this.options.store.save(this.options.holder, state);
      if (saved) {
        this.state = state;
        this.savedSeq = this.handledSeq;
      } else {
        this.loseLease();
      }
    } catch (error) {
      this.options.logger.warn('discord_gateway.save_failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private onClose(generation: number, code: number): void {
    if (generation !== this.generation) return;
    this.clearTimer('heartbeatTimer');
    this.socket = null;
    if (this.stopped) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.fatal = true;
      this.options.logger.error('discord_gateway.fatal_close', { code });
      this.clearTimer('leaseTimer');
      this.leased = false;
      void this.options.store
        .release(this.options.holder)
        .catch(() => undefined);
      return;
    }
    if (FRESH_SESSION_CLOSE_CODES.has(code)) {
      this.state = null;
      this.handledSeq = null;
      this.receivedSeq = null;
      void this.options.store
        .save(this.options.holder, null)
        .catch(() => undefined);
    }
    this.options.logger.info('discord_gateway.closed', { code });
    this.generation += 1;
    this.scheduleReconnect();
  }
}
