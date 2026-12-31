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

async function pausing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError && error.payload.kind === 'unavailable')
      throw new Error('The terminal is unreachable for now.', { cause: error });
    throw error;
  }
}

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
  const start = Math.max(
    params.fromOffset,
    terminal.endOffset - (params.maxReplayBytes ?? terminal.endOffset),
  );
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
  if (signal.aborted) return;
  const socket = openTerminalSocket(attach, {
    fromOffset: Math.max(offsetOf(from.sequence), params.fromOffset),
  });
  const abort = (): void => socket.close();
  signal.addEventListener('abort', abort, { once: true });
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
}

interface Writer {
  readonly socket: TerminalSocket;
  readonly owner: string;
  checkedAt: number;
  idle?: ReturnType<typeof setTimeout>;
}

const writers = new Map<string, Promise<Writer>>();

function openWriter(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  chatId: string,
  terminalId: string,
  key: string,
): Promise<Writer> {
  const created = (async (): Promise<Writer> => {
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
    const socket = openTerminalSocket(attach, {
      fromOffset: 0,
      maxReplayBytes: 0,
      ack: true,
    });
    await socket.opened;
    return { socket, owner, checkedAt: Date.now() };
  })();
  writers.set(key, created);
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

const HANDLED_TIMEOUT_MS = 60_000;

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
      if (error instanceof WebCoreError) throw error;
      return null;
    });
    if (writer === null) continue;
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
    if (!(await writer.socket.handled(HANDLED_TIMEOUT_MS))) return null;
    return writer;
  }
  return null;
}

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
  return { ...terminal, cols, rows };
}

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
  const { withIdempotency } = await import('@/lib/web-core/idempotency');
  return withIdempotency(
    session,
    { name: 'worker.terminal.restore', result: RESTORE.result },
    _meta.idempotencyKey,
    params,
    async (): Promise<WorkerTerminalRestoreResult> => {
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
    () => isRealtimeStreamEnabled(),
  ),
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
