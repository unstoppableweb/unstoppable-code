import {
  CanopyErrorPayloadSchema,
  CanopyStreamCursorSchema,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WorkerTerminalAttachItemSchema,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type WorkerTerminalAttachItem,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from './invoker';
import { beforePasteMark } from './paste-marks';

export interface DurablePtyDimensions {
  readonly cols: number;
  readonly rows: number;
}

export type DurablePtyClientState = 'idle' | 'connecting' | 'open' | 'closed';

export interface DurableTerminalConnection {
  readonly invoker: CoreCoworkInvoker;
  readonly signal: AbortSignal;
}

export type DurablePtyCloseReason =
  | {
      readonly kind: 'connection-lost';
      readonly phase: 'connecting' | 'open';
      readonly gone?: true;
    }
  | {
      readonly kind: 'sandbox-asleep';
      readonly wakeAllowed: boolean;
      readonly cloudCode?: string;
    }
  | {
      readonly kind: 'refused';
      readonly reason: 'insufficient_credits' | 'rate_limited';
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | { readonly kind: 'exit'; readonly code: number | null };

export interface DurablePtyResume {
  readonly terminalId: string;
  readonly offset: number;
}

export interface DurablePtyClientOptions {
  readonly client: () => DurableTerminalConnection | undefined;
  readonly chatId: string;
  readonly dimensions?: DurablePtyDimensions;
  readonly resume?: DurablePtyResume;
  readonly env?: Readonly<Record<string, string>>;
  readonly wake?: boolean;
  readonly onData: (bytes: Uint8Array) => void;
  readonly onClose: (reason: DurablePtyCloseReason) => void;
  readonly onOpen?: () => void;
  readonly randomUUID?: () => string;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
}

interface PendingInput {
  rest: Uint8Array;
  readonly submits: boolean;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

type Frame =
  | {
      readonly kind: 'item';
      readonly cursor: CanopyStreamCursor;
      readonly item: WorkerTerminalAttachItem;
    }
  | {
      readonly kind: 'end';
      readonly completed: boolean;
      readonly error: CanopyErrorPayload | null;
    };

const ROOTS =
  WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.roots.list'];
const CREATE =
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.create'];
const WRITE_MAX_BYTES = 512 * 1024;
const CUT_WINDOW_BYTES = 8;
const ATTEMPTS = 5;
const INITIAL_DELAY_MS = 500;
const MAX_DELAY_MS = 8_000;
const DRAIN_TIMEOUT_MS = 5_000;
const NO_CONNECTION: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The web core connection is closed.',
  retry: { kind: 'same_request' },
};
const INVALID_FRAME: CanopyErrorPayload = {
  kind: 'internal',
  message: 'The terminal stream sent an invalid frame.',
  retry: { kind: 'never' },
};
const GONE_CODES: ReadonlySet<string> = new Set([
  'worker.terminal.notFound',
  'worker.terminal.snapshotRequired',
]);
export const DURABLE_PTY_SKIPPED_MARKER =
  '\r\n\x1b[2m[Earlier output skipped]\x1b[0m\r\n';

const isGone = (error: CanopyErrorPayload): boolean =>
  error.kind === 'not_found' ||
  error.retry.kind === 'never' ||
  (error.code !== undefined && GONE_CODES.has(error.code));

function asleepOf(
  error: CanopyErrorPayload,
): { wakeAllowed: boolean; cloudCode?: string } | null {
  if (error.kind !== 'failed_precondition') return null;
  const details = isRecordValue(error.details) ? error.details : null;
  if (details?.reason !== 'sandbox_sleeping') return null;
  const { cloudCode } = details;
  return {
    wakeAllowed: details.wakeAllowed !== false,
    ...(typeof cloudCode === 'string' ? { cloudCode } : {}),
  };
}

function refusedOf(
  error: CanopyErrorPayload,
): Extract<DurablePtyCloseReason, { kind: 'refused' }> | null {
  const details = isRecordValue(error.details) ? error.details : null;
  const reason = details?.reason;
  const retryAfterSeconds = details?.retryAfterSeconds;
  return reason === 'insufficient_credits' || reason === 'rate_limited'
    ? {
        kind: 'refused',
        reason,
        message: error.message,
        ...(typeof retryAfterSeconds === 'number' ? { retryAfterSeconds } : {}),
      }
    : null;
}

const isRecordValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const payloadOf = (error: unknown): CanopyErrorPayload =>
  error instanceof CoreCoworkRequestError
    ? error.payload
    : {
        kind: 'internal',
        message: 'The terminal call failed.',
        retry: { kind: 'never' },
      };

const delayOf = (attempt: number): number =>
  Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** attempt);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function toFrame(value: unknown): Frame {
  if (isRecord(value) && value.kind === 'item') {
    const cursor = CanopyStreamCursorSchema.safeParse(value.cursor);
    const item = WorkerTerminalAttachItemSchema.safeParse(value.item);
    if (cursor.success && item.success)
      return { kind: 'item', cursor: cursor.data, item: item.data };
  }
  if (isRecord(value) && value.kind === 'end') {
    const error = CanopyErrorPayloadSchema.safeParse(value.error);
    return {
      kind: 'end',
      completed: value.outcome === 'completed',
      error: error.success ? error.data : null,
    };
  }
  return { kind: 'end', completed: false, error: INVALID_FRAME };
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

function bytesOf(item: WorkerTerminalAttachItem): Uint8Array {
  return item.encoding === 'utf8'
    ? new TextEncoder().encode(item.data)
    : Uint8Array.from(atob(item.data), (char) => char.charCodeAt(0));
}

function chunkEnd(input: Uint8Array, room: number): number {
  if (input.length <= room) return input.length;
  let end = room;
  while (end > 0 && room - end < 3 && (input[end] & 0xc0) === 0x80) end -= 1;
  const from = Math.max(0, end - CUT_WINDOW_BYTES);
  const around = input.subarray(from, end + CUT_WINDOW_BYTES);
  return from + beforePasteMark(String.fromCharCode(...around), end - from);
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.length, 0),
  );
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

export class DurablePtyClient {
  private readonly readState: () => DurablePtyClientState;
  private readonly readResume: () => DurablePtyResume | undefined;
  readonly connect: () => void;
  readonly write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly resize: (dimensions: DurablePtyDimensions) => void;
  readonly dispose: () => void;
  get state(): DurablePtyClientState {
    return this.readState();
  }
  get resume(): DurablePtyResume | undefined {
    return this.readResume();
  }
  constructor(options: DurablePtyClientOptions) {
    const { onData, onClose, onOpen } = options;
    const schedule = options.setTimeout ?? globalThis.setTimeout;
    const cancel = options.clearTimeout ?? globalThis.clearTimeout;
    const randomUUID =
      options.randomUUID ?? ((): string => crypto.randomUUID());
    const scope = { chatId: options.chatId };
    const sizeOf = (size: DurablePtyDimensions): DurablePtyDimensions => ({
      cols: size.cols,
      rows: size.rows,
    });
    let dimensions = options.dimensions && sizeOf(options.dimensions);
    let applied: DurablePtyDimensions | undefined;
    let state: DurablePtyClientState = 'idle';
    let terminalId = options.resume?.terminalId;
    let exited = false;
    let stream: CoreCoworkStream | undefined;
    let draining: CoreCoworkStream | undefined;
    let drainTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let failures = 0;
    let cursor: CanopyStreamCursor | null = null;
    let offset = options.resume?.offset ?? 0;
    let queued: (PendingInput | { readonly size: DurablePtyDimensions })[] = [];
    let writing = false;
    const closed = (): boolean => state === 'closed';
    const live = (): DurableTerminalConnection => {
      const current = options.client();
      if (!current || current.signal.aborted)
        throw new CoreCoworkRequestError(NO_CONNECTION);
      return current;
    };
    const request = async (
      method: string,
      params: Record<string, unknown>,
      headers?: Readonly<Record<string, string>>,
    ): Promise<unknown> => {
      const reply = await live().invoker.request(
        method,
        params,
        headers && { headers },
      );
      if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
      return reply.value;
    };
    const patiently = async (
      method: string,
      params: Record<string, unknown>,
      headers?: Readonly<Record<string, string>>,
    ): Promise<unknown> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await request(method, params, headers);
        } catch (error) {
          if (
            closed() ||
            payloadOf(error).kind !== 'unavailable' ||
            attempt + 1 >= ATTEMPTS
          )
            throw error;
          await new Promise((resolve) => schedule(resolve, delayOf(attempt)));
          if (closed()) throw error;
        }
      }
    };

    const kill = (): void => {
      if (terminalId === undefined || exited) return;
      void request('worker.terminal.kill', { scope, terminalId }).catch(
        () => undefined,
      );
    };
    const stop = (): void => {
      state = 'closed';
      if (timer !== undefined) cancel(timer);
      timer = undefined;
      void stream?.close();
      stream = undefined;
      for (const next of queued) if ('rest' in next) next.resolve();
      queued = [];
    };
    const finish = (reason: DurablePtyCloseReason): void => {
      if (state === 'closed') return;
      if (reason.kind === 'exit') exited = true;
      else kill();
      stop();
      onClose(reason);
    };
    const lost = (gone = false): void =>
      finish({
        kind: 'connection-lost',
        phase: state === 'open' ? 'open' : 'connecting',
        ...(gone ? { gone: true } : {}),
      });

    const deliver = (
      at: CanopyStreamCursor,
      item: WorkerTerminalAttachItem,
    ): void => {
      if (
        cursor !== null &&
        at.daemonEpoch === cursor.daemonEpoch &&
        at.sequence <= cursor.sequence
      )
        return;
      cursor = at;
      failures = 0;
      if (item.truncatedBefore)
        onData(new TextEncoder().encode(DURABLE_PTY_SKIPPED_MARKER));
      if (closed()) return;
      const bytes = bytesOf(item).subarray(
        Math.max(0, offset - item.fromOffset),
      );
      offset = Math.max(offset, item.toOffset);
      if (bytes.length > 0) onData(bytes);
      if (closed()) return;
      if (item.exit !== null) {
        const { code } = item.exit;
        finish({ kind: 'exit', code: typeof code === 'number' ? code : null });
      }
    };

    const endDrain = (): void => {
      if (drainTimer !== undefined) cancel(drainTimer);
      drainTimer = undefined;
      void draining?.close();
      draining = undefined;
    };
    const drainOn = (handle: CoreCoworkStream): void => {
      if (exited) {
        void handle.close();
        return;
      }
      endDrain();
      draining = handle;
      drainTimer = schedule(endDrain, DRAIN_TIMEOUT_MS);
    };

    const retry = (error: CanopyErrorPayload | null): void => {
      void stream?.close();
      stream = undefined;
      const gone = error !== null && isGone(error);
      if (state === 'closed' || gone || failures >= ATTEMPTS) {
        lost(gone);
        return;
      }
      timer = schedule(() => {
        timer = undefined;
        void attach();
      }, delayOf(failures));
      failures += 1;
    };

    const read = async (
      handle: CoreCoworkStream,
      client: DurableTerminalConnection,
    ): Promise<void> => {
      for (;;) {
        const next = await handle.next().catch(() => ({ done: true }) as const);
        const frame = next.done ? null : toFrame(next.value);
        if (draining === handle) {
          if (frame === null || frame.kind === 'end' || frame.item.exit)
            endDrain();
          else continue;
          return;
        }
        if (stream !== handle) return;
        if (frame === null) {
          retry(null);
          return;
        }
        if (frame.kind === 'item') {
          deliver(frame.cursor, frame.item);
          continue;
        }
        if (frame.completed) lost();
        else retry(client.signal.aborted ? null : frame.error);
        return;
      }
    };

    const attach = async (): Promise<void> => {
      if (state === 'closed' || terminalId === undefined) return;
      let used: DurableTerminalConnection | undefined;
      let handle: CoreCoworkStream;
      try {
        used = live();
        handle = await used.invoker.openStream('worker.terminal.attach', {
          scope,
          terminalId,
          fromOffset: offset,
          ...(cursor === null ? {} : { cursor }),
        });
      } catch (error) {
        retry(used?.signal.aborted === false ? payloadOf(error) : null);
        return;
      }
      if (closed()) drainOn(handle);
      else {
        stream = handle;
        failures = 0;
        if (state === 'connecting') {
          state = 'open';
          onOpen?.();
          if (
            !closed() &&
            dimensions &&
            (dimensions.cols !== applied?.cols ||
              dimensions.rows !== applied.rows)
          )
            this.resize(dimensions);
        }
      }
      void read(handle, used);
    };

    const start = async (): Promise<void> => {
      if (terminalId === undefined) {
        const created = dimensions ?? { cols: 80, rows: 24 };
        try {
          const wake = options.wake === true;
          let cwdRootId: string | undefined;
          if (!wake) {
            const { roots } = ROOTS.result.parse(
              await patiently('worker.filesystem.roots.list', { scope }),
            );
            if (closed()) return;
            const [root] = roots;
            if (root === undefined)
              throw new Error('The chat has no file root.');
            cwdRootId = root.fileRootId;
          }
          const terminal = CREATE.result.parse(
            await patiently(
              'worker.terminal.create',
              {
                scope,
                ...(cwdRootId === undefined ? {} : { cwdRootId }),
                cwdRelativePath: '',
                ...created,
                kind: 'interactive',
                ...(options.env === undefined
                  ? {}
                  : { env: { ...options.env } }),
                ...(wake ? { wake: true } : {}),
                _meta: { idempotencyKey: randomUUID() },
              },
              wake
                ? {
                    [CLOUD_SESSION_WAKE_HEADER]:
                      CLOUD_SESSION_WAKE_HEADER_VALUE,
                  }
                : undefined,
            ),
          );
          terminalId = terminal.terminalId;
          applied = created;
        } catch (error) {
          const payload = payloadOf(error);
          const asleep = asleepOf(payload);
          const refused = refusedOf(payload);
          if (asleep !== null) finish({ kind: 'sandbox-asleep', ...asleep });
          else if (refused !== null) finish(refused);
          else lost();
          return;
        }
        if (closed()) {
          kill();
          return;
        }
      }
      await attach();
    };

    const drain = async (): Promise<void> => {
      writing = true;
      while (
        queued.length > 0 &&
        state === 'open' &&
        terminalId !== undefined
      ) {
        const head = queued[0];
        if (head !== undefined && 'size' in head) {
          queued.shift();
          const after = queued[0];
          if (after !== undefined && 'size' in after) continue;
          try {
            await request('worker.terminal.resize', {
              scope,
              terminalId,
              ...head.size,
            });
            applied = head.size;
          } catch {}
          continue;
        }
        const held: PendingInput[] = [];
        const chunks: Uint8Array[] = [];
        let room = WRITE_MAX_BYTES;
        for (const next of queued) {
          if ('size' in next) break;
          const end = chunkEnd(next.rest, room);
          if (end === 0) break;
          held.push(next);
          chunks.push(next.rest.subarray(0, end));
          next.rest = next.rest.subarray(end);
          room -= end;
          if (next.submits || next.rest.length > 0) break;
        }
        let settled = held.length;
        try {
          await request('worker.terminal.write', {
            scope,
            terminalId,
            input: toBase64(concat(chunks)),
            encoding: 'base64',
          });
          const whole = held.filter(({ rest }) => rest.length === 0);
          for (const input of whole) input.resolve();
          settled = whole.length;
        } catch (error) {
          const payload = payloadOf(error);
          if (
            payload.kind === 'not_found' ||
            (payload.code !== undefined && GONE_CODES.has(payload.code))
          )
            lost();
          for (const input of held) input.reject(error);
        }
        queued.splice(0, settled);
      }
      writing = false;
    };

    this.readState = (): DurablePtyClientState => state;
    this.readResume = (): DurablePtyResume | undefined =>
      terminalId === undefined ? undefined : { terminalId, offset };
    this.connect = (): void => {
      if (state !== 'idle') return;
      state = 'connecting';
      void start();
    };
    this.write = (bytes): Promise<void> => {
      if (state !== 'open' || bytes.length === 0) return Promise.resolve();
      return new Promise((resolve, reject) => {
        queued.push({
          rest: bytes,
          submits: bytes.includes(13),
          resolve,
          reject,
        });
        if (!writing) void drain();
      });
    };
    this.resize = (next): void => {
      dimensions = sizeOf(next);
      if (state !== 'open') return;
      queued.push({ size: dimensions });
      if (!writing) void drain();
    };
    this.dispose = (): void => {
      if (state === 'closed') return;
      const open = stream;
      stream = undefined;
      kill();
      stop();
      if (open) drainOn(open);
    };
  }
}
