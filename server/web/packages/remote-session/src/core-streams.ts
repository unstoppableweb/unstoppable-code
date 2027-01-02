import { z } from 'zod';
import {
  CoreEventParamsSchema,
  REMOTE_CORE_GATE_CODES,
  stableStringify,
  type CoreCallError,
  type CoreCallResult,
  type CoreSubscribeParams,
} from '@canopy/protocol/remote-control';
import { RpcClosedError } from './rpc-peer';
import type { SchedulerPort } from './scheduler';

export type CoreStreamEvent =
  | { kind: 'open' }
  | { kind: 'frame'; frame: unknown }
  | {
      kind: 'paused';
      reason: 'disconnected' | 'stream_ended' | 'refused';
      error?: CoreCallError;
    }
  | { kind: 'ended' };

export type CoreStreamListener = (event: CoreStreamEvent) => void;

export interface CoreStreamSession {
  subscribe(
    request: Omit<CoreSubscribeParams, 'expiry'>,
    wanted: () => boolean,
  ): Promise<CoreCallResult>;
  unsubscribe(subscriptionKey: string): Promise<void>;
}

interface CoreStream {
  readonly operation: string;
  readonly version: number;
  readonly params: unknown;
  readonly listeners: Set<CoreStreamListener>;
  key: string | null;
  open: boolean;
  openedAt: number;
  reopens: number;
  reopenTimer: unknown;
}

const REOPEN_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];
const MAX_REOPEN_DELAY_MS = 30_000;
const OPEN_MS_THAT_RESETS_REOPENS = 30_000;

const refusedForGood = ({ kind, code, retry }: CoreCallError): boolean =>
  retry?.kind === 'never' &&
  kind !== 'resource_exhausted' &&
  code !== REMOTE_CORE_GATE_CODES.deliveryExpired;

const EndFrameSchema = z.object({ kind: z.literal('end') });
const StartsAtCursorSchema = z.object({
  cursor: z.object({ sequence: z.number() }),
});

export class CoreStreams {
  private readonly streams = new Map<string | symbol, CoreStream>();
  private session: CoreStreamSession | null = null;
  private lastKey = 0;

  constructor(
    private readonly scheduler: SchedulerPort,
    private readonly onError: (error: unknown) => void,
  ) {}

  subscribe(
    operation: string,
    version: number,
    params: unknown,
    listener: CoreStreamListener,
  ): () => void {
    const missesEventsWhenShared =
      StartsAtCursorSchema.safeParse(params).success;
    const identity = missesEventsWhenShared
      ? Symbol(operation)
      : stableStringify([operation, version, params]);
    const stream: CoreStream = this.streams.get(identity) ?? {
      operation,
      version,
      params,
      listeners: new Set(),
      key: null,
      open: false,
      openedAt: 0,
      reopens: 0,
      reopenTimer: null,
    };
    this.streams.set(identity, stream);
    const entry: CoreStreamListener = (event) => listener(event);
    stream.listeners.add(entry);
    if (stream.open)
      queueMicrotask(() => {
        if (stream.open && stream.listeners.has(entry))
          this.tell(entry, { kind: 'open' });
      });
    else this.start(stream);
    return () => {
      if (!stream.listeners.delete(entry) || stream.listeners.size > 0) return;
      this.streams.delete(identity);
      const { key } = stream;
      this.shut(stream);
      if (key !== null && this.session) this.release(this.session, key);
    };
  }

  sessionOpened(session: CoreStreamSession): void {
    this.session = session;
    for (const stream of Array.from(this.streams.values())) {
      stream.reopens = 0;
      this.start(stream);
    }
  }

  sessionClosed(): void {
    this.session = null;
    for (const stream of Array.from(this.streams.values()))
      if (stream.key === null) this.shut(stream);
      else this.pause(stream, { kind: 'paused', reason: 'disconnected' });
  }

  end(): void {
    this.session = null;
    const streams = Array.from(this.streams.values());
    this.streams.clear();
    for (const stream of streams) {
      const listeners = Array.from(stream.listeners);
      stream.listeners.clear();
      this.shut(stream);
      for (const listener of listeners) this.tell(listener, { kind: 'ended' });
    }
  }

  handleEvent(payload: unknown): void {
    const event = CoreEventParamsSchema.safeParse(payload);
    if (!event.success) return;
    const { subscriptionKey, frame } = event.data;
    const stream = Array.from(this.streams.values()).find(
      ({ key }) => key === subscriptionKey,
    );
    if (!stream) return;
    this.confirm(stream);
    this.emit(stream, { kind: 'frame', frame });
    if (
      stream.key === subscriptionKey &&
      EndFrameSchema.safeParse(frame).success
    ) {
      this.pause(stream, { kind: 'paused', reason: 'stream_ended' });
      this.reopenLater(stream);
    }
  }

  private start(stream: CoreStream): void {
    const { session } = this;
    if (session === null || stream.key !== null) return;
    this.shut(stream);
    this.lastKey += 1;
    const key = `core-stream-${this.lastKey}`;
    stream.key = key;
    const wanted = (): boolean => stream.key === key;
    const { operation, version, params } = stream;
    void session
      .subscribe({ subscriptionKey: key, operation, version, params }, wanted)
      .then(
        (answer) => {
          if (!wanted()) return;
          if (answer.ok) this.confirm(stream);
          else this.refuse(stream, answer.error);
        },
        (error: unknown) => {
          if (!wanted()) return;
          this.release(session, key);
          this.refuse(stream, {
            kind: 'unavailable',
            message:
              error instanceof Error
                ? error.message.slice(0, 2000)
                : 'The computer could not open the stream.',
          });
        },
      );
  }

  private confirm(stream: CoreStream): void {
    if (stream.open) return;
    stream.open = true;
    stream.openedAt = this.scheduler.now();
    this.emit(stream, { kind: 'open' });
  }

  private refuse(stream: CoreStream, error: CoreCallError): void {
    this.pause(stream, { kind: 'paused', reason: 'refused', error });
    if (!refusedForGood(error)) this.reopenLater(stream);
  }

  private reopenLater(stream: CoreStream): void {
    if (
      this.session === null ||
      stream.key !== null ||
      stream.listeners.size === 0
    )
      return;
    const delay = REOPEN_DELAYS_MS[stream.reopens] ?? MAX_REOPEN_DELAY_MS;
    stream.reopens += 1;
    this.scheduler.clearTimeout(stream.reopenTimer);
    stream.reopenTimer = this.scheduler.setTimeout(
      () => this.start(stream),
      delay,
    );
  }

  private shut(stream: CoreStream): void {
    this.scheduler.clearTimeout(stream.reopenTimer);
    stream.reopenTimer = null;
    stream.key = null;
    stream.open = false;
  }

  private pause(
    stream: CoreStream,
    event: Extract<CoreStreamEvent, { kind: 'paused' }>,
  ): void {
    if (
      stream.open &&
      this.scheduler.now() - stream.openedAt >= OPEN_MS_THAT_RESETS_REOPENS
    )
      stream.reopens = 0;
    this.shut(stream);
    this.emit(stream, event);
  }

  private release(session: CoreStreamSession, key: string): void {
    session.unsubscribe(key).catch((error: unknown) => {
      if (!(error instanceof RpcClosedError)) this.onError(error);
    });
  }

  private emit(stream: CoreStream, event: CoreStreamEvent): void {
    for (const listener of Array.from(stream.listeners))
      if (stream.listeners.has(listener)) this.tell(listener, event);
  }

  private tell(listener: CoreStreamListener, event: CoreStreamEvent): void {
    try {
      listener(event);
    } catch (error) {
      this.onError(error);
    }
  }
}
