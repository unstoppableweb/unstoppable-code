// ---------------------------------------------------------------------------
// The Discord gateway connection (CAN-9007): one WebSocket session to
// Discord, held by one worker at a time, that survives restarts.
//
// Nothing lost, nothing doubled:
// - Events are handled one at a time, in order. The sequence the worker
//   resumes from only moves past an event once its handler finished
//   (recorded the message, or decided to drop it). A handler that fails
//   closes the connection without moving it, so Discord replays that event.
// - Every handled sequence is kept in the session row (the ones that matter
//   at once, the rest within seconds), and the connection is never closed
//   with 1000 or 1001, which would end the session. A restarted worker takes
//   the lease and resumes: Discord replays everything after that sequence.
// - Replays are safe: the channel core records each message once per
//   message id, so a replayed message is a duplicate that starts nothing.
// - A session Discord won't resume (it was gone too long) starts fresh; the
//   READY that follows lists the servers the bot is in, and the handler
//   reconciles them, so a server it was removed from meanwhile is closed.
//   Messages sent while no session existed at all are not replayed by
//   Discord; that window is the outage, and is logged.
// - A lease in the session row keeps one connection per application: a
//   worker that loses it stops and leaves the session to the new holder.
//
// The bot token is used only to identify and resume; it is never logged.
// ---------------------------------------------------------------------------

import type {
  DiscordGatewayLease,
  DiscordGatewaySessionStore,
  DiscordGatewayState,
} from './session-store';

/** Discord's gateway opcodes. */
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

/** Close codes Discord answers for a mistake no reconnect fixes. */
const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  4004, 4010, 4011, 4012, 4013, 4014,
]);
/** Close codes after which the session can't be resumed. */
const FRESH_SESSION_CLOSE_CODES: ReadonlySet<number> = new Set([4007, 4009]);

/**
 * The code this worker closes with. Anything but 1000 and 1001 keeps the
 * session resumable, which a restart relies on.
 */
export const DISCORD_RESUMABLE_CLOSE_CODE = 4900;

export const DISCORD_GATEWAY_LEASE_MS = 45_000;
export const DISCORD_GATEWAY_LEASE_RENEW_MS = 15_000;
/** Unimportant sequences are saved at most this often. */
export const DISCORD_GATEWAY_SEQUENCE_SAVE_MS = 5_000;
const RECONNECT_BACKOFF_MAX_MS = 60_000;
/**
 * How many times one event is retried before it is skipped. A handler that
 * fails the same way every time would otherwise replay that event forever
 * and block every event behind it.
 */
export const DISCORD_GATEWAY_EVENT_RETRIES_MAX = 5;

/** Whether a resume URL is Discord's own gateway, over TLS. */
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

/** One dispatched event. */
export interface DiscordGatewayEvent {
  readonly name: string;
  readonly data: unknown;
  /** The bot's user id, from READY. */
  readonly botUserId: string;
}

/**
 * Handles one event. `done` lets the sequence move past it; `retry` closes
 * the connection so Discord replays it. `important` saves the sequence at
 * once rather than within seconds.
 */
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
  /**
   * The bot's user id, known before connecting: a resumed session gets
   * RESUMED, never READY, so it can't learn the id from the gateway.
   */
  readonly botUserId: string;
  /** Discord's gateway URL for a new session (`GET /gateway/bot`). */
  readonly gatewayUrl: () => Promise<string>;
  readonly connect: DiscordGatewayConnect;
  readonly store: DiscordGatewaySessionStore;
  /** This worker's lease holder id. */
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

/** One application's gateway connection. */
export class DiscordGatewayClient {
  private readonly options: DiscordGatewayOptions;
  private readonly random: () => number;
  private stopped = false;
  private leased = false;
  private state: DiscordGatewayState | null = null;
  /** The last sequence a handler finished; what a resume sends. */
  private handledSeq: number | null = null;
  /** The last sequence received; what a heartbeat sends. */
  private receivedSeq: number | null = null;
  private savedSeq: number | null = null;
  private botUserId: string;
  private socket: DiscordGatewaySocket | null = null;
  /** Bumped per connection, so a closed one's queue never runs on. */
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  private heartbeatTimer: Timer | null = null;
  private heartbeatAcked = true;
  private leaseTimer: Timer | null = null;
  private saveTimer: Timer | null = null;
  private reconnectTimer: Timer | null = null;
  private failures = 0;
  private fatal = false;
  /** When the lease was last taken or renewed, epoch milliseconds. */
  private leaseRenewedAt = 0;
  /** The sequence being retried and how often, for the retry cap. */
  private retrySeq: number | null = null;
  private retryCount = 0;

  constructor(options: DiscordGatewayOptions) {
    this.options = options;
    this.botUserId = options.botUserId;
    this.random = options.random ?? Math.random;
  }

  /** Whether a fatal close (a bad token or intents) stopped the client. */
  get isFatal(): boolean {
    return this.fatal;
  }

  /** The last sequence handled; tests and shutdown read it. */
  get handledSequence(): number | null {
    return this.handledSeq;
  }

  /** Takes the lease (retrying until it is free), then connects. */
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

  /**
   * Stops: waits for the event being handled, saves the handled sequence,
   * closes without ending the session, and releases the lease.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer('heartbeatTimer');
    this.clearTimer('leaseTimer');
    this.clearTimer('saveTimer');
    this.clearTimer('reconnectTimer');
    // The event being handled finishes and moves the sequence; the ones
    // queued behind it don't start, and the resume replays them.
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
      // A failed renewal is retried while the lease still holds; once it
      // would have expired, another worker may hold it, so this one stops.
      renewed = Date.now() - this.leaseRenewedAt < DISCORD_GATEWAY_LEASE_MS;
    }
    if (this.stopped) return;
    if (!renewed) {
      this.loseLease();
      return;
    }
    this.scheduleLeaseRenewal();
  }

  /**
   * Another worker holds the session now (or may): close without ending
   * the session, so the holder resumes it, and wait to take the lease back.
   */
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
          // No ack since the last beat: a zombie connection.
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

  /** Closes this connection, keeping the session, and reconnects. */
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
        // `d` says whether the session can be resumed.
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
    // In order, one at a time; a closed connection's events never run.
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
          // Discord never replays READY on a resume: identify again so a
          // fresh READY reaches the handler. The stored session keeps the old
          // one until the new READY saves; a worker that takes over in
          // between resumes it, gets op 9 and identifies, which is harmless.
          if (name === 'READY') {
            this.state = null;
            this.handledSeq = null;
            this.receivedSeq = null;
          }
          // The sequence stays: a resume replays this event. The backoff
          // keeps growing until an event is handled.
          this.dropConnection();
          return;
        }
        // The same event failed every time: skip it rather than block every
        // event behind it.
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
        // The row names another holder: the lease is gone.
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
      // A bad token or intents: no reconnect fixes it. Free the lease so a
      // fixed deployment takes over at once, and log it for alerting.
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
