// ---------------------------------------------------------------------------
// Web core cloud terminal streams (CAN-4160 part 2): `worker.terminal.attach`,
// `.write`, `.resize` and `.restore`'s reattach (CAN-5708), brokered by this
// server over Core's durable terminal daemon (`terminal-socket.ts`). The
// daemon's attach token, minted by Core for one terminal and owner and valid
// 60 s, never leaves the server.
//
// Attach is a web core stream. Its cursor names the daemon epoch, so a cursor
// from a restarted daemon is `snapshotRequired`, and counts two sequences per
// byte offset: output ending at offset n is 2n, and the exit item, at the
// offset the final output ended, is 2n + 1, so it still follows that output.
// A dropped socket (the daemon's 15-minute cap, a slow reader, a lost
// connection) pauses the stream; the pump then reattaches from the last
// offset with a fresh token. Access to the chat is rechecked at most every
// 20 s, as the cloud events route does.
//
// Write and resize go through one socket per caller, chat and terminal that
// this server instance keeps for 60 s after its last use; a caller who sends
// writes concurrently or from several instances gets no ordering between
// them, so the client sends one at a time. Write is idempotency `none`: the
// bytes are sent once, never replayed.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
  type CanopyStreamCursor,
  type WorkerTerminal,
  type WorkerTerminalAttachItem,
  type WorkerTerminalAttachParams,
  type WorkerTerminalResizeParams,
  type WorkerTerminalRestoreParams,
  type WorkerTerminalRestoreResult,
  type WorkerTerminalWriteParams,
  type WorkerTerminalWriteResult,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  defineWebCoreStream,
  refuse,
  WebCoreError,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
  type WebCoreStreamSource,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import {
  openTerminalSocket,
  type TerminalSocket,
} from '@/lib/web-core/terminal-socket';
import {
  call,
  notFound,
  SANDBOX_TERMINALS,
  scopedChat,
  terminalOf,
  type WebCoreSandboxTerminals,
} from '@/lib/web-core/terminals';

const ATTACH = WORKER_TERMINAL_STREAM_DEFINITIONS['worker.terminal.attach'];
const WRITE = WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.write'];
const RESIZE =
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.resize'];
const RESTORE =
  WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS['worker.terminal.restore'];

/** The daemon's own bound of unacknowledged items per attachment. */
const MAX_IN_FLIGHT = 128;
const ACCESS_RECHECK_MS = 20_000;
const WRITER_IDLE_MS = 60_000;
const DAEMON_MAX_FRAME_BYTES = 1 << 20;

const outputSequence = (offset: number): number => offset * 2;
const exitSequence = (offset: number): number => offset * 2 + 1;
const offsetOf = (sequence: number): number => Math.floor(sequence / 2);

function snapshotRequired(message: string): WebCoreError {
  return refuse('failed_precondition', message, {
    code: 'worker.terminal.snapshotRequired',
    retry: { kind: 'after_refresh', resource: 'worker.terminal.get' },
  });
}

/**
 * A Core call whose transient refusal pauses a stream (a plain error, which
 * the pump resumes) instead of ending it.
 */
async function pausing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError && error.payload.kind === 'unavailable')
      throw new Error('The terminal is unreachable for now.', { cause: error });
    throw error;
  }
}

/**
 * Rechecks the caller's access to the chat and answers its current Core
 * session; a refusal is typed. A transient one is never retried as is: input
 * must not be sent twice.
 */
function stillOwned(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  chatId: string,
  mode: 'read' | 'mutate',
): Promise<string> {
  return call(
    terminals,
    session,
    chatId,
    mode,
    (_core, target) => Promise.resolve(target.coreAgentSessionId),
    'never',
  );
}

/**
 * The chat moved to another Core session (a continuation): a socket opened
 * for the earlier one reaches a terminal the chat no longer owns.
 */
function superseded(): WebCoreError {
  return refuse(
    'not_found',
    'The terminal belongs to an earlier session of this chat.',
    { code: 'worker.terminal.notFound' },
  );
}

async function open(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalAttachParams,
): Promise<WebCoreStreamStart> {
  const chatId = scopedChat(session, params.scope);
  const terminal = await call(terminals, session, chatId, 'read', (core, t) =>
    core.getSessionTerminal(
      t.accountId,
      t.coreAgentSessionId,
      params.terminalId,
      { key: t.key },
    ),
  );
  if (params.fromOffset > terminal.endOffset)
    throw refuse('invalid_argument', 'fromOffset is past the terminal output.');
  const cursor = params.cursor ?? null;
  if (
    cursor !== null &&
    (cursor.daemonEpoch !== terminal.epoch ||
      offsetOf(cursor.sequence) > terminal.endOffset)
  )
    throw snapshotRequired('The cursor is from another terminal epoch.');
  // The replay bound picks where a fresh stream starts, once: a resume always
  // continues from what the client acknowledged.
  const start = Math.max(
    params.fromOffset,
    terminal.endOffset - (params.maxReplayBytes ?? terminal.endOffset),
  );
  // Output before the start was skipped: the stored opening item tells
  // `frames` to flag the first item, until an ack passes it (as desktop's
  // `truncatedBefore: replayFrom > fromOffset`).
  const clipped =
    cursor === null && start > params.fromOffset
      ? {
          first: item(
            { daemonEpoch: terminal.epoch, sequence: exitSequence(start) },
            {
              terminalId: params.terminalId,
              fromOffset: start,
              toOffset: start,
              data: '',
              encoding: 'base64',
              truncatedBefore: true,
              exit: null,
            },
            () => Promise.resolve(),
          ),
        }
      : {};
  return {
    from: cursor ?? {
      daemonEpoch: terminal.epoch,
      sequence: outputSequence(start),
    },
    acceptedCursor: cursor,
    maxInFlight: MAX_IN_FLIGHT,
    ...clipped,
  };
}

function item(
  cursor: CanopyStreamCursor,
  body: WorkerTerminalAttachItem,
  ready: () => Promise<void>,
): Extract<WebCoreStreamFrame, { readonly kind: 'item' }> {
  return {
    kind: 'item',
    cursor,
    itemId: `${body.terminalId}:${cursor.sequence}`,
    occurredAt: new Date().toISOString(),
    item: body,
    ready,
  };
}

async function* frames(
  terminals: WebCoreSandboxTerminals,
  context: Parameters<WebCoreStreamSource['frames']>[0],
): AsyncGenerator<WebCoreStreamFrame> {
  const { session, from, signal } = context;
  const parsed = ATTACH.params.safeParse(context.params);
  if (!parsed.success)
    throw refuse('internal', 'The stored attach params are unreadable.');
  const params = parsed.data;
  const chatId = scopedChat(session, params.scope);
  const { terminalId } = params;
  const { attach, owner } = await pausing(() =>
    call(terminals, session, chatId, 'read', async (core, t) => ({
      attach: await core.attachSessionTerminal(
        t.accountId,
        t.coreAgentSessionId,
        terminalId,
        {
          key: t.key,
          wake: false,
        },
      ),
      owner: t.coreAgentSessionId,
    })),
  );
  if (attach.epoch !== from.daemonEpoch)
    throw snapshotRequired('The terminal daemon restarted.');
  // Cancelled while the token was minted: open nothing.
  if (signal.aborted) return;
  const socket = openTerminalSocket(attach, {
    fromOffset: Math.max(offsetOf(from.sequence), params.fromOffset),
  });
  const abort = (): void => socket.close();
  signal.addEventListener('abort', abort, { once: true });
  // The opening item marks a clipped start: the first item says so.
  let clipped = context.first !== undefined;
  let checkedAt = Date.now();
  const ready = async (): Promise<void> => {
    if (Date.now() - checkedAt < ACCESS_RECHECK_MS) return;
    const current = await pausing(() =>
      stillOwned(terminals, session, chatId, 'read'),
    );
    if (current !== owner) throw superseded();
    checkedAt = Date.now();
  };
  try {
    for await (const event of socket.events()) {
      if (event.kind === 'exit') {
        const cursor = {
          daemonEpoch: attach.epoch,
          sequence: exitSequence(event.offset),
        };
        yield item(
          cursor,
          {
            terminalId,
            fromOffset: event.offset,
            toOffset: event.offset,
            data: '',
            encoding: 'base64',
            truncatedBefore: clipped,
            exit: { code: event.code, signal: event.signal },
          },
          ready,
        );
        yield { kind: 'end', outcome: 'completed', error: null };
        return;
      }
      const toOffset = event.fromOffset + event.data.byteLength;
      if (toOffset === event.fromOffset) continue;
      yield item(
        { daemonEpoch: attach.epoch, sequence: outputSequence(toOffset) },
        {
          terminalId,
          fromOffset: event.fromOffset,
          toOffset,
          data: Buffer.from(event.data).toString('base64'),
          encoding: 'base64',
          truncatedBefore: event.truncatedBefore || clipped,
          exit: null,
        },
        ready,
      );
      clipped = false;
    }
  } finally {
    signal.removeEventListener('abort', abort);
    socket.close();
  }
  // Closed before the exit: the pump resumes from the last item it sent.
}

interface Writer {
  readonly socket: TerminalSocket;
  /** The chat's Core session the socket was opened for. */
  readonly owner: string;
  checkedAt: number;
  idle?: ReturnType<typeof setTimeout>;
}

/** The write sockets of this server instance, by caller, chat and terminal. */
const writers = new Map<string, Promise<Writer>>();

function openWriter(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  chatId: string,
  terminalId: string,
  key: string,
): Promise<Writer> {
  const created = (async (): Promise<Writer> => {
    // Input runs code, so the socket is minted like the PTY credential today:
    // a mutation under the worktree's terminal claim.
    const { attach, owner } = await call(
      terminals,
      session,
      chatId,
      'mutate',
      async (core, t) => ({
        attach: await core.attachSessionTerminal(
          t.accountId,
          t.coreAgentSessionId,
          terminalId,
          {
            key: t.key,
            wake: false,
          },
        ),
        owner: t.coreAgentSessionId,
      }),
      'never',
    );
    // From the end, with no replay: this socket only writes.
    const socket = openTerminalSocket(attach, {
      fromOffset: 0,
      maxReplayBytes: 0,
      ack: true,
    });
    await socket.opened;
    return { socket, owner, checkedAt: Date.now() };
  })();
  writers.set(key, created);
  // Drained, so its output never queues; forgotten once the socket closes.
  void created
    .then(async (writer) => {
      for await (const event of writer.socket.events()) void event;
      clearTimeout(writer.idle);
    })
    .catch(() => undefined)
    .finally(() => {
      if (writers.get(key) === created) writers.delete(key);
    });
  return created;
}

/**
 * The daemon drops a sender that makes no progress for 30 s, which settles
 * the wait; this bounds one that keeps making slow progress.
 */
const HANDLED_TIMEOUT_MS = 60_000;

/** Sends `data` on the caller's write socket; false when none could carry it. */
async function sendInput(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  chatId: string,
  terminalId: string,
  data: Uint8Array<ArrayBuffer> | string,
): Promise<Writer | null> {
  const key = JSON.stringify([session.principalId, chatId, terminalId]);
  for (const fresh of [false, true]) {
    const pending = fresh ? undefined : writers.get(key);
    const writer = await (
      pending ?? openWriter(terminals, session, chatId, terminalId, key)
    ).catch((error: unknown) => {
      // A typed refusal (lost access, no such terminal) answers the call.
      if (error instanceof WebCoreError) throw error;
      return null;
    });
    if (writer === null) continue;
    // shortcut: the chat's session is rechecked every ACCESS_RECHECK_MS, not
    // per keystroke, so input may reach a superseded session's terminal for
    // that long after a continuation; check per write if that matters.
    if (Date.now() - writer.checkedAt >= ACCESS_RECHECK_MS) {
      if (
        (await stillOwned(terminals, session, chatId, 'mutate')) !==
        writer.owner
      ) {
        writer.socket.close();
        throw superseded();
      }
      writer.checkedAt = Date.now();
    }
    if (!writer.socket.send(data)) {
      writer.socket.close();
      if (writers.get(key) === pending) writers.delete(key);
      continue;
    }
    clearTimeout(writer.idle);
    writer.idle = setTimeout(() => writer.socket.close(), WRITER_IDLE_MS);
    // Each pod has its own socket: answering only once the daemon handled the
    // frame keeps one client's sequential writes in order across pods. Not
    // handled in time, the socket is closed and the input is never resent.
    if (!(await writer.socket.handled(HANDLED_TIMEOUT_MS))) return null;
    return writer;
  }
  return null;
}

/** Not delivered: the terminal exited, or its daemon could not be reached. */
function undelivered(): WebCoreError {
  return refuse('failed_precondition', 'The terminal is not accepting input.', {
    code: 'worker.terminal.invalidState',
    retry: { kind: 'after_refresh', resource: 'worker.terminal.get' },
  });
}

const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

async function write(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalWriteParams,
): Promise<WorkerTerminalWriteResult> {
  const chatId = scopedChat(session, params.scope);
  if (params.encoding === 'base64' && !BASE64.test(params.input))
    throw refuse('invalid_argument', 'The input is not base64.');
  const bytes = new Uint8Array(Buffer.from(params.input, params.encoding));
  if (bytes.byteLength === 0)
    throw refuse('invalid_argument', 'The input is empty.');
  // One binary frame each, and the daemon drops a frame over 1 MiB unread.
  if (bytes.byteLength > DAEMON_MAX_FRAME_BYTES)
    throw refuse('invalid_argument', 'The input is over 1 MiB once encoded.');
  const writer = await sendInput(
    terminals,
    session,
    chatId,
    params.terminalId,
    bytes,
  );
  if (writer === null) throw undelivered();
  return {
    acceptedBytes: bytes.byteLength,
    outputOffset: writer.socket.endOffset,
  };
}

/** `retry` is a transient read's retry: a keyed caller's is its key. */
async function resize(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalResizeParams,
  retry: 'same_request' | 'same_idempotency_key' = 'same_request',
): Promise<WorkerTerminal> {
  const chatId = scopedChat(session, params.scope);
  const { cols, rows } = params;
  const writer = await sendInput(
    terminals,
    session,
    chatId,
    params.terminalId,
    JSON.stringify({ type: 'resize', cols, rows }),
  );
  if (writer === null) throw undelivered();
  const terminal = await call(
    terminals,
    session,
    chatId,
    'read',
    async (core, t) =>
      terminalOf(
        chatId,
        await core.getSessionTerminal(
          t.accountId,
          t.coreAgentSessionId,
          params.terminalId,
          { key: t.key },
        ),
        await t.cwdRootId(),
      ),
    retry,
  );
  // The daemon applies a resize after it answers; report the one just sent.
  return { ...terminal, cols, rows };
}

/**
 * Reattaches to a terminal that is still running in the chat's sandbox: it
 * resizes it and answers the offset to attach from. Core terminals outlive a
 * dropped page, so this is how a reload reconnects. Core cannot restart a
 * shell under the same id, so a snapshot is refused rather than ignored.
 */
async function restore(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalRestoreParams,
): Promise<WorkerTerminalRestoreResult> {
  const chatId = scopedChat(session, params.scope);
  if (params.snapshot !== undefined)
    throw refuse(
      'capability_unavailable',
      'Cloud terminals cannot be recreated from a snapshot.',
      {
        details: { unsupported: ['snapshot'] },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      },
    );
  const { _meta, terminalId, cols, rows } = params;
  // Loaded lazily: the record store brings the persistence layer.
  const { withIdempotency } = await import('@/lib/web-core/idempotency');
  return withIdempotency(
    session,
    { name: 'worker.terminal.restore', result: RESTORE.result },
    _meta.idempotencyKey,
    params,
    async (): Promise<WorkerTerminalRestoreResult> => {
      // Keyed: a transient failure is retried with the same key.
      const live = await call(
        terminals,
        session,
        chatId,
        'read',
        (core, t) =>
          core.getSessionTerminal(
            t.accountId,
            t.coreAgentSessionId,
            terminalId,
            { key: t.key },
          ),
        'same_idempotency_key',
      );
      // Nothing to recreate it from: an exited terminal is gone here.
      if (live.status !== 'running') throw notFound();
      const resized = await resize(
        terminals,
        session,
        { scope: { chatId }, terminalId, cols, rows },
        'same_idempotency_key',
      );
      if (resized.state !== 'running') throw notFound();
      return {
        terminalId,
        state: 'running',
        restored: true,
        recreated: false,
        outputOffset: resized.outputOffset,
      };
    },
  );
}

/** The handlers by operation, for tests; the dispatcher uses the map below. */
export const WEB_CORE_TERMINAL_ATTACH_HANDLERS = {
  open,
  frames,
  write,
  resize,
  restore,
};

export const WEB_CORE_TERMINAL_ATTACH_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'worker.terminal.attach': defineWebCoreStream(
    'worker.terminal.attach',
    ATTACH,
    ({ session, params }) => open(SANDBOX_TERMINALS, session, params),
    (context) => frames(SANDBOX_TERMINALS, context),
    // Items reach the client only over the connection's push stream.
    () => isRealtimeStreamEnabled(),
  ),
  // No `available` below: these open nothing beyond what the connection
  // route already gates behind canopy-cloud-agents (CAN-6924).
  'worker.terminal.write': defineWebCoreOperation(
    'worker.terminal.write',
    WRITE,
    ({ session, params }) => write(SANDBOX_TERMINALS, session, params),
  ),
  'worker.terminal.resize': defineWebCoreOperation(
    'worker.terminal.resize',
    RESIZE,
    ({ session, params }) => resize(SANDBOX_TERMINALS, session, params),
  ),
  'worker.terminal.restore': defineWebCoreOperation(
    'worker.terminal.restore',
    RESTORE,
    ({ session, params }) => restore(SANDBOX_TERMINALS, session, params),
  ),
};
