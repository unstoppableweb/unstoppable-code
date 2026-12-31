import type { Duplex } from 'node:stream';
import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_CHUNK_BYTES,
  TUNNEL_MAX_STREAM_ID,
  TUNNEL_MAX_STREAMS,
  TUNNEL_SESSION_WINDOW_BYTES,
  TunnelCreditParamsSchema,
  TunnelDataParamsSchema,
  TunnelEndParamsSchema,
  TunnelOpenParamsSchema,
  TunnelOpenResultSchema,
  TunnelResetParamsSchema,
  TunnelStreamIdSchema,
  type TunnelDestinationClass,
  type TunnelOpenFailureCode,
  type TunnelOpenResult,
  type TunnelResetCode,
} from '@canopy/protocol/remote-control';
import {
  TunnelClosedError,
  TunnelOpenError,
  TunnelResetError,
  TunnelSocket,
} from './tunnel-socket';
import { isRecord } from '../type-guards';

export interface TunnelTransport {
  notify(
    name: string,
    payload: unknown,
    options: { compress: boolean },
  ): boolean;
  request(
    method: string,
    params: unknown,
    options: { timeoutMs: number | null },
  ): Promise<unknown>;
  heldBytes?(): number;
  onHeldBytesReleased?(listener: () => void): () => void;
}

export interface TunnelOpenRequest {
  host: string;
  port: number;
  class: TunnelDestinationClass;
  tls: boolean;
}

export type TunnelOpenDecision =
  | { ok: true; socket: Duplex }
  | { ok: false; code: TunnelOpenFailureCode };

export type TunnelOpenHandler = (
  request: TunnelOpenRequest,
  signal: AbortSignal,
) => Promise<TunnelOpenDecision>;

export const refuseTunnelOpens: TunnelOpenHandler = () =>
  Promise.resolve({ ok: false, code: 'unavailable' });

export interface TunnelStreamMuxOptions {
  role: 'controller' | 'host';
  transport: TunnelTransport;
  open?: TunnelOpenHandler;
  initialWindowBytes?: number;
  sessionWindowBytes?: number;
  maxStreams?: number;
  openTimeoutMs?: number;
  heldBytesLimit?: number;
  creditTickMs?: number;
}

export interface TunnelStreamCounters {
  outstandingBytes: number;
  uncreditedBytes: number;
}

export interface TunnelMuxProblems {
  malformed: number;
  overruns: number;
  stray: number;
}

type QueueEntry =
  | {
      kind: 'data';
      bytes: Buffer;
      offset: number;
      done: (error?: Error | null) => void;
    }
  | { kind: 'end'; done: (error?: Error | null) => void };

interface StreamState {
  id: number;
  socket: TunnelSocket;
  open: boolean;
  compress: boolean;
  queue: QueueEntry[];
  outstanding: number;
  localEnded: boolean;
  uncredited: number;
  pendingCredit: number;
  remoteEnded: boolean;
  sniffed: boolean;
  early: Buffer[];
  earlyEnd: boolean;
  endDone: ((error?: Error | null) => void) | null;
}

const BURST_CHUNKS = 16;
const DEFAULT_HELD_BYTES_LIMIT = 4 * 1024 * 1024;
const CREDIT_TICK_MS = 10;
const DEFAULT_OPEN_TIMEOUT_MS = 30_000;
const TLS_HANDSHAKE_RECORD = 0x16;

function namedStream(payload: unknown): { readonly streamId: number } | null {
  if (!isRecord(payload)) return null;
  const parsed = TunnelStreamIdSchema.safeParse(payload.streamId);
  return parsed.success ? { streamId: parsed.data } : null;
}

export class TunnelStreamMux {
  private readonly streams = new Map<number, StreamState>();
  private readonly dialing = new Map<number, AbortController>();
  private readonly destinations = new Map<Duplex, number>();
  private readonly ready = new Set<StreamState>();
  private readonly sessionBlocked = new Set<StreamState>();
  private readonly window: number;
  private readonly sessionWindow: number;
  private readonly maxStreams: number;
  private inFlight = 0;
  private received = 0;
  private streamIdCursor = 0;
  private pumpHandle: ReturnType<typeof setImmediate> | null = null;
  private readonly creditDue = new Set<StreamState>();
  private creditTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingRelease = false;
  private creditOverdue = false;
  private readonly stopWatchingHeld: (() => void) | null;
  private closed = false;
  readonly problems: TunnelMuxProblems = {
    malformed: 0,
    overruns: 0,
    stray: 0,
  };

  constructor(private readonly options: TunnelStreamMuxOptions) {
    this.window = options.initialWindowBytes ?? TUNNEL_INITIAL_WINDOW_BYTES;
    this.sessionWindow =
      options.sessionWindowBytes ?? TUNNEL_SESSION_WINDOW_BYTES;
    this.maxStreams = options.maxStreams ?? TUNNEL_MAX_STREAMS;
    this.stopWatchingHeld =
      options.transport.onHeldBytesReleased?.(() => this.heldReleased()) ??
      null;
  }

  get inFlightBytes(): number {
    return this.inFlight;
  }

  get streamCount(): number {
    return this.streams.size + this.dialing.size;
  }

  private occupiedSlots(): number {
    let flushing = 0;
    for (const streamId of this.destinations.values()) {
      if (!this.streams.has(streamId)) flushing += 1;
    }
    return this.streamCount + flushing;
  }

  counters(streamId: number): TunnelStreamCounters | null {
    const stream = this.streams.get(streamId);
    if (!stream) return null;
    return {
      outstandingBytes: stream.outstanding,
      uncreditedBytes: stream.uncredited,
    };
  }

  openStream(
    host: string,
    port: number,
    options: { class: TunnelDestinationClass; tls?: boolean },
  ): TunnelSocket {
    if (this.options.role !== 'controller') {
      throw new Error('Only a controller opens tunnel streams.');
    }
    const tls = options.tls === true;
    const id = this.streamIdCursor + 1;
    const stream = this.createStream(id, host, port, tls, false);
    if (this.closed || id > TUNNEL_MAX_STREAM_ID) {
      const error = this.closed
        ? new TunnelClosedError()
        : new TunnelOpenError('limit');
      stream.socket.destroy(error);
      return stream.socket;
    }
    this.streamIdCursor = id;
    this.streams.set(id, stream);
    this.options.transport
      .request(
        REMOTE_METHODS.tunnelOpen,
        {
          streamId: id,
          host,
          port,
          class: options.class,
          ...(tls ? { tls } : {}),
        },
        { timeoutMs: this.options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS },
      )
      .then(
        (value) => {
          const result = TunnelOpenResultSchema.safeParse(value);
          this.settleOpen(
            stream,
            result.success ? result.data : { ok: false, code: 'unavailable' },
          );
        },
        () => {
          if (this.streams.get(stream.id) === stream)
            this.send(
              REMOTE_EVENTS.tunnelReset,
              { streamId: id, code: 'cancelled' },
              stream,
            );
          this.settleOpen(stream, { ok: false, code: 'unavailable' });
        },
      );
    return stream.socket;
  }

  async serveOpen(params: unknown): Promise<TunnelOpenResult> {
    const request = TunnelOpenParamsSchema.parse(params);
    if (this.options.role !== 'host' || this.closed) {
      return { ok: false, code: 'unavailable' };
    }
    if (request.streamId <= this.streamIdCursor) {
      throw new Error('Tunnel stream ids must increase.');
    }
    this.streamIdCursor = request.streamId;
    if (this.occupiedSlots() >= this.maxStreams) {
      return { ok: false, code: 'limit' };
    }
    const open = this.options.open ?? refuseTunnelOpens;
    const abort = new AbortController();
    this.dialing.set(request.streamId, abort);
    const tls = request.tls === true;
    let decision: TunnelOpenDecision;
    try {
      decision = await open(
        {
          host: request.host,
          port: request.port,
          class: request.class,
          tls,
        },
        abort.signal,
      );
    } catch {
      decision = { ok: false, code: 'unreachable' };
    } finally {
      this.dialing.delete(request.streamId);
    }
    if (!decision.ok) return { ok: false, code: decision.code };
    if (abort.signal.aborted || this.closed) {
      decision.socket.destroy();
      return { ok: false, code: 'unavailable' };
    }
    const stream = this.createStream(
      request.streamId,
      request.host,
      request.port,
      tls,
      true,
    );
    this.streams.set(stream.id, stream);
    const destination = decision.socket;
    this.destinations.set(destination, stream.id);
    destination.once('close', () => this.destinations.delete(destination));
    splice(stream.socket, destination, () => {
      if (this.isLive(stream)) this.reset(stream, 'error');
    });
    return { ok: true };
  }

  handleEvent(name: string, payload: unknown): boolean {
    try {
      switch (name) {
        case REMOTE_EVENTS.tunnelData:
          this.receiveData(payload);
          return true;
        case REMOTE_EVENTS.tunnelCredit:
          this.receiveCredit(payload);
          return true;
        case REMOTE_EVENTS.tunnelEnd:
          this.receiveEnd(payload);
          return true;
        case REMOTE_EVENTS.tunnelReset:
          this.receiveReset(payload);
          return true;
        default:
          return false;
      }
    } catch {
      this.problems.malformed += 1;
      return true;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pumpHandle) clearImmediate(this.pumpHandle);
    this.pumpHandle = null;
    if (this.creditTimer) clearTimeout(this.creditTimer);
    this.creditTimer = null;
    this.creditDue.clear();
    this.stopWatchingHeld?.();
    for (const abort of Array.from(this.dialing.values())) abort.abort();
    this.dialing.clear();
    for (const destination of Array.from(this.destinations.keys()))
      destination.destroy();
    this.destinations.clear();
    for (const stream of Array.from(this.streams.values())) {
      const error = new TunnelClosedError();
      this.forget(stream, error);
      stream.socket.destroy(error);
    }
  }

  private createStream(
    id: number,
    host: string,
    port: number,
    tls: boolean,
    open: boolean,
  ): StreamState {
    const stream: StreamState = {
      id,
      socket: new TunnelSocket(
        {
          streamId: id,
          host,
          port,
          connecting: !open,
          creditOnRead: this.options.role === 'controller',
        },
        {
          write: (chunk, done) => this.enqueue(stream, chunk, done),
          end: (done) => this.enqueueEnd(stream, done),
          consumed: (bytes) => this.consumed(stream, bytes),
          setCompression: (enabled) => {
            stream.compress = enabled;
          },
          destroyed: (error) => this.socketDestroyed(stream, error),
        },
      ),
      open,
      compress: !tls,
      queue: [],
      outstanding: 0,
      localEnded: false,
      uncredited: 0,
      pendingCredit: 0,
      remoteEnded: false,
      sniffed: false,
      early: [],
      earlyEnd: false,
      endDone: null,
    };
    return stream;
  }

  private settleOpen(stream: StreamState, result: TunnelOpenResult): void {
    if (this.streams.get(stream.id) !== stream) return;
    if (!result.ok) {
      const error = new TunnelOpenError(result.code);
      this.forget(stream, error);
      stream.socket.destroy(error);
      return;
    }
    stream.open = true;
    stream.socket.markConnected();
    const early = stream.early.splice(0);
    for (const bytes of early) stream.socket.deliver(bytes);
    if (stream.earlyEnd) {
      stream.earlyEnd = false;
      stream.socket.deliverEnd();
      this.completeIfDone(stream);
    }
    this.markReady(stream);
  }

  private isLive(stream: StreamState): boolean {
    return !this.closed && this.streams.get(stream.id) === stream;
  }

  private enqueue(
    stream: StreamState,
    chunk: Buffer,
    done: (error?: Error | null) => void,
  ): void {
    if (!this.isLive(stream)) {
      done(new TunnelClosedError());
      return;
    }
    if (chunk.byteLength === 0) {
      done();
      return;
    }
    stream.queue.push({ kind: 'data', bytes: chunk, offset: 0, done });
    this.markReady(stream);
  }

  private enqueueEnd(
    stream: StreamState,
    done: (error?: Error | null) => void,
  ): void {
    if (!this.isLive(stream)) {
      done(new TunnelClosedError());
      return;
    }
    stream.queue.push({ kind: 'end', done });
    this.markReady(stream);
  }

  private markReady(stream: StreamState): void {
    if (stream.queue.length === 0 || !this.isLive(stream)) return;
    this.ready.add(stream);
    this.schedulePump();
  }

  private schedulePump(): void {
    if (this.pumpHandle !== null || this.closed) return;
    this.pumpHandle = setImmediate(() => {
      this.pumpHandle = null;
      this.pump();
    });
  }

  private pump(): void {
    this.flushCredits(this.creditOverdue);
    let sent = 0;
    let blocked = false;
    while (sent < BURST_CHUNKS && !this.closed) {
      let progressed = false;
      for (const stream of Array.from(this.ready)) {
        if (sent >= BURST_CHUNKS || this.closed) break;
        const head = stream.queue[0];
        if (head?.kind === 'data' && stream.open && this.heldBacklog()) {
          blocked = true;
          continue;
        }
        this.ready.delete(stream);
        if (!head || !stream.open || !this.isLive(stream)) continue;
        if (head.kind === 'end') {
          stream.queue.shift();
          stream.localEnded = true;
          if (
            !this.send(REMOTE_EVENTS.tunnelEnd, { streamId: stream.id }, stream)
          )
            return;
          stream.endDone = head.done;
          this.settleEnd(stream);
          this.completeIfDone(stream);
          sent += 1;
          progressed = true;
          continue;
        }
        const streamRoom = this.window - stream.outstanding;
        if (streamRoom <= 0) continue;
        const sessionRoom = this.sessionWindow - this.inFlight;
        if (sessionRoom <= 0) {
          this.sessionBlocked.add(stream);
          continue;
        }
        const size = Math.min(
          head.bytes.byteLength - head.offset,
          TUNNEL_MAX_CHUNK_BYTES,
          streamRoom,
          sessionRoom,
        );
        const bytes = head.bytes.subarray(head.offset, head.offset + size);
        if (this.options.role === 'controller') this.sniffClient(stream, bytes);
        if (
          !this.send(
            REMOTE_EVENTS.tunnelData,
            { streamId: stream.id, bytes },
            stream,
          )
        )
          return;
        stream.outstanding += size;
        this.inFlight += size;
        head.offset += size;
        stream.socket.noteActivity();
        if (head.offset === head.bytes.byteLength) {
          stream.queue.shift();
          head.done();
        }
        sent += 1;
        progressed = true;
        if (stream.queue.length > 0) this.ready.add(stream);
      }
      if (!progressed) break;
    }
    if (blocked) this.awaitingRelease = true;
    if (sent >= BURST_CHUNKS && this.ready.size > 0) this.schedulePump();
  }

  private sniffClient(stream: StreamState, bytes: Uint8Array): void {
    if (stream.sniffed) return;
    stream.sniffed = true;
    if (bytes[0] === TLS_HANDSHAKE_RECORD) stream.compress = false;
  }

  private send(name: string, payload: unknown, stream: StreamState): boolean {
    return this.options.transport.notify(name, payload, {
      compress: stream.compress,
    });
  }

  private heldBacklog(): boolean {
    return (
      (this.options.transport.heldBytes?.() ?? 0) >
      (this.options.heldBytesLimit ?? DEFAULT_HELD_BYTES_LIMIT)
    );
  }

  private heldReleased(): void {
    if (!this.awaitingRelease || this.closed || this.heldBacklog()) return;
    this.awaitingRelease = false;
    this.schedulePump();
  }

  private consumed(stream: StreamState, bytes: number): void {
    if (!this.isLive(stream)) return;
    stream.pendingCredit += bytes;
    this.creditDue.add(stream);
    if (stream.pendingCredit >= this.window / 4) this.flushCredits(false);
    else this.scheduleCreditFlush();
  }

  private scheduleCreditFlush(): void {
    if (this.creditTimer !== null || this.closed) return;
    this.creditTimer = setTimeout(() => {
      this.creditTimer = null;
      this.flushCredits(true);
    }, this.options.creditTickMs ?? CREDIT_TICK_MS);
    this.creditTimer.unref?.();
  }

  private flushCredits(all: boolean): void {
    if (this.creditDue.size === 0 || this.closed) return;
    if (this.heldBacklog()) {
      this.awaitingRelease = true;
      if (all) this.creditOverdue = true;
      return;
    }
    if (all) {
      this.creditOverdue = false;
      if (this.creditTimer) clearTimeout(this.creditTimer);
      this.creditTimer = null;
    }
    const quarter = this.window / 4;
    for (const stream of Array.from(this.creditDue)) {
      const credit = stream.pendingCredit;
      if (!this.isLive(stream) || credit === 0) {
        this.creditDue.delete(stream);
        continue;
      }
      if (!all && credit < quarter) continue;
      this.creditDue.delete(stream);
      stream.pendingCredit = 0;
      stream.uncredited -= credit;
      this.received -= credit;
      this.send(
        REMOTE_EVENTS.tunnelCredit,
        { streamId: stream.id, bytes: credit },
        stream,
      );
      this.completeIfDone(stream);
    }
    if (this.creditDue.size > 0) this.scheduleCreditFlush();
  }

  private socketDestroyed(stream: StreamState, error: Error | null): void {
    if (!this.isLive(stream)) return;
    if (
      error === null &&
      stream.localEnded &&
      stream.queue.length === 0 &&
      stream.socket.writableFinished &&
      stream.socket.readableEnded
    ) {
      this.completeIfDone(stream);
      return;
    }
    this.forget(stream, error ?? new TunnelClosedError());
    this.send(
      REMOTE_EVENTS.tunnelReset,
      { streamId: stream.id, code: error ? 'error' : 'cancelled' },
      stream,
    );
  }

  private completeIfDone(stream: StreamState): void {
    if (
      stream.localEnded &&
      stream.remoteEnded &&
      stream.queue.length === 0 &&
      stream.outstanding === 0 &&
      stream.uncredited === 0 &&
      this.streams.get(stream.id) === stream
    ) {
      this.forget(stream);
    }
  }

  private settleEnd(stream: StreamState): void {
    if (stream.outstanding > 0 || !stream.endDone) return;
    const done = stream.endDone;
    stream.endDone = null;
    done();
  }

  private forget(
    stream: StreamState,
    error: Error = new TunnelClosedError(),
  ): void {
    if (this.streams.get(stream.id) === stream) this.streams.delete(stream.id);
    const freed = stream.outstanding;
    this.inFlight -= stream.outstanding;
    this.received -= stream.uncredited;
    stream.outstanding = 0;
    stream.uncredited = 0;
    stream.pendingCredit = 0;
    this.ready.delete(stream);
    this.sessionBlocked.delete(stream);
    this.creditDue.delete(stream);
    stream.early.length = 0;
    const queued = stream.queue.splice(0);
    for (const entry of queued) entry.done(error);
    const endDone = stream.endDone;
    stream.endDone = null;
    endDone?.(error);
    if (freed > 0) this.wakeSessionBlocked();
  }

  private wakeSessionBlocked(): void {
    if (this.sessionBlocked.size === 0) return;
    const woken = Array.from(this.sessionBlocked).filter(
      (blocked) => blocked.queue.length > 0 && this.isLive(blocked),
    );
    this.sessionBlocked.clear();
    if (woken.length === 0) return;
    const rest = Array.from(this.ready).filter(
      (stream) => !woken.includes(stream),
    );
    this.ready.clear();
    for (const stream of [...woken, ...rest]) this.ready.add(stream);
    this.schedulePump();
  }

  private reset(stream: StreamState, code: TunnelResetCode): void {
    const error = new TunnelResetError(code);
    this.forget(stream, error);
    this.send(REMOTE_EVENTS.tunnelReset, { streamId: stream.id, code }, stream);
    stream.socket.destroy(error);
    this.abandonDestination(stream.id);
  }

  private abandonDestination(streamId: number): void {
    for (const [destination, id] of Array.from(this.destinations)) {
      if (id === streamId) destination.destroy();
    }
  }

  private malformed(payload: unknown): void {
    this.problems.malformed += 1;
    const ref = namedStream(payload);
    if (ref === null) return;
    const stream = this.streams.get(ref.streamId);
    if (stream) this.reset(stream, 'protocol');
    else this.refuseDialing(ref.streamId);
  }

  private refuseDialing(streamId: number): boolean {
    const dialing = this.dialing.get(streamId);
    if (!dialing) return false;
    dialing.abort();
    this.options.transport.notify(
      REMOTE_EVENTS.tunnelReset,
      { streamId, code: 'protocol' },
      { compress: false },
    );
    return true;
  }

  private live(streamId: number, openingAllowed = false): StreamState | null {
    const stream = this.streams.get(streamId);
    if (stream?.open || (stream && openingAllowed)) return stream;
    if (stream) {
      this.problems.malformed += 1;
      this.reset(stream, 'protocol');
      return null;
    }
    if (this.refuseDialing(streamId)) {
      this.problems.malformed += 1;
      return null;
    }
    this.problems.stray += 1;
    return null;
  }

  private receiveData(payload: unknown): void {
    const parsed = TunnelDataParamsSchema.safeParse(payload);
    if (!parsed.success) {
      this.malformed(payload);
      return;
    }
    const stream = this.live(parsed.data.streamId, true);
    if (!stream) return;
    const size = parsed.data.bytes.byteLength;
    if (stream.remoteEnded) {
      this.problems.malformed += 1;
      this.reset(stream, 'protocol');
      return;
    }
    if (
      stream.uncredited + size > this.window ||
      this.received + size > this.sessionWindow
    ) {
      this.problems.overruns += 1;
      this.reset(stream, 'flow_control');
      return;
    }
    stream.uncredited += size;
    this.received += size;
    const bytes = parsed.data.bytes;
    if (this.options.role === 'host') this.sniffClient(stream, bytes);
    const chunk = Buffer.from(bytes);
    if (stream.open) stream.socket.deliver(chunk);
    else stream.early.push(chunk);
  }

  private receiveCredit(payload: unknown): void {
    const parsed = TunnelCreditParamsSchema.safeParse(payload);
    if (!parsed.success) {
      this.malformed(payload);
      return;
    }
    const stream = this.live(parsed.data.streamId);
    if (!stream) return;
    if (parsed.data.bytes > stream.outstanding) {
      this.problems.malformed += 1;
      this.reset(stream, 'protocol');
      return;
    }
    stream.outstanding -= parsed.data.bytes;
    this.inFlight -= parsed.data.bytes;
    this.settleEnd(stream);
    this.wakeSessionBlocked();
    this.markReady(stream);
    this.completeIfDone(stream);
  }

  private receiveEnd(payload: unknown): void {
    const parsed = TunnelEndParamsSchema.safeParse(payload);
    if (!parsed.success) {
      this.malformed(payload);
      return;
    }
    const stream = this.live(parsed.data.streamId, true);
    if (!stream) return;
    if (stream.remoteEnded) {
      this.problems.malformed += 1;
      this.reset(stream, 'protocol');
      return;
    }
    stream.remoteEnded = true;
    if (!stream.open) {
      stream.earlyEnd = true;
      return;
    }
    stream.socket.deliverEnd();
    this.completeIfDone(stream);
  }

  private receiveReset(payload: unknown): void {
    const parsed = TunnelResetParamsSchema.safeParse(payload);
    const ref = parsed.success ? parsed.data : namedStream(payload);
    if (!parsed.success) this.problems.malformed += 1;
    if (!ref) return;
    const dialing = this.dialing.get(ref.streamId);
    if (dialing) {
      dialing.abort();
      return;
    }
    this.abandonDestination(ref.streamId);
    const stream = this.streams.get(ref.streamId);
    if (!stream) {
      this.problems.stray += 1;
      return;
    }
    const error = new TunnelResetError(
      parsed.success ? parsed.data.code : 'protocol',
    );
    this.forget(stream, error);
    stream.socket.destroy(error);
  }
}

function splice(stream: TunnelSocket, socket: Duplex, fail: () => void): void {
  let writing = 0;
  stream.on('data', (chunk: Buffer) => {
    writing += 1;
    const more = socket.write(chunk, (error) => {
      writing -= 1;
      if (error) fail();
      else stream.credit(chunk.byteLength);
    });
    if (!more) stream.pause();
  });
  socket.on('drain', () => stream.resume());
  stream.on('end', () => socket.end());
  socket.pipe(stream);
  socket.on('error', (error: Error) => {
    fail();
    stream.destroy(error);
  });
  socket.on('close', () => {
    if (writing > 0) fail();
    if (!stream.writableEnded || !stream.readableEnded) stream.destroy();
  });
  stream.on('error', () => socket.destroy());
  stream.on('close', () => {
    if (stream.errored || !stream.readableEnded || !stream.writableFinished)
      socket.destroy();
  });
}
