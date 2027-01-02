import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  prepareTranslatedToolCall,
  type CodexStdioMcpToolCallTransform,
} from './mcp-tool-call-transform';
export type {
  CodexStdioMcpToolCallTransform,
  McpToolCallTranslation,
} from './mcp-tool-call-transform';

export interface McpToolCallRefusal {
  readonly refusal: string;
}

export type CodexStdioMcpToolCallGate = (call: {
  toolName: string;
  arguments: unknown;
  signal: AbortSignal;
}) => Promise<boolean | McpToolCallRefusal>;

export type CodexStdioMcpToolListTransform = (page: {
  grant?: number;
  cursor?: string;
  result: unknown;
  reader?: string;
  failed?: boolean;
  closed?: boolean;
  requested?: boolean;
  ticket?: unknown;
}) => unknown;

async function notifyList(
  transform: CodexStdioMcpToolListTransform,
  page: {
    cursor?: string;
    reader: string;
    failed?: boolean;
    closed?: boolean;
    requested?: boolean;
    ticket?: unknown;
  },
): Promise<unknown> {
  try {
    return await transform({ ...page, result: undefined });
  } catch {
    return undefined;
  }
}

const MAX_PENDING_TOOL_LISTS = 64;
const PENDING_TOOL_LIST_TTL_MS = 60_000;
const MAX_RETIRED_TOOL_LISTS = 256;
const MAX_TOOL_LIST_ID_CHARS = 256;
const MAX_TOOL_LIST_CURSOR_CHARS = 16 * 1024;
const RETIRED_TOOL_LIST_TTL_MS = 10 * 60_000;

interface ToolLists {
  readonly pending: Map<string, PendingToolList>;
  readonly retired: Map<string, number>;
}

interface PendingToolList {
  readonly cursor?: string;
  readonly expires: number;
  ticket?: Promise<unknown>;
}

const MAX_FRAME_BYTES = 2 * 1024 * 1024;

const MAX_READ_AHEAD_BYTES = 2 * MAX_FRAME_BYTES;

function cancels(frame: Buffer, id: string | number): boolean {
  try {
    const message: unknown = JSON.parse(frame.toString('utf8'));
    return (
      isRecord(message) &&
      message.method === 'notifications/cancelled' &&
      isRecord(message.params) &&
      message.params.requestId === id
    );
  } catch {
    return false;
  }
}

async function* frames(source: Readable): AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  for await (const value of source) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      const part = chunk.subarray(offset, end);
      if (pending.length + part.length > MAX_FRAME_BYTES)
        throw new Error('MCP message exceeds the supported size.');
      pending = pending.length ? Buffer.concat([pending, part]) : part;
      offset = end;
      if (newline >= 0) {
        yield pending;
        pending = Buffer.alloc(0);
      }
    }
  }
  if (pending.length) yield Buffer.concat([pending, Buffer.from('\n')]);
}

async function writeFrame(
  target: Writable,
  frame: Buffer | string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('MCP connection closed.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    target.write(frame, (error) => {
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function approved(
  gate: CodexStdioMcpToolCallGate,
  toolName: string,
  args: unknown,
  signal: AbortSignal,
): Promise<boolean | string> {
  return new Promise((resolve) => {
    const finish = (value: boolean | string): void => {
      signal.removeEventListener('abort', onAbort);
      resolve(signal.aborted ? false : value);
    };
    const onAbort = (): void => finish(false);
    if (signal.aborted) return finish(false);
    signal.addEventListener('abort', onAbort, { once: true });
    void Promise.resolve()
      .then(() => gate({ toolName, arguments: args, signal }))
      .then(
        (value) =>
          finish(
            value === true
              ? true
              : isRecord(value) && typeof value.refusal === 'string'
                ? value.refusal
                : false,
          ),
        () => finish(false),
      );
  });
}

function requestKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

function expireToolLists(
  { pending, retired }: ToolLists,
  now: number,
): PendingToolList[] {
  const expired: PendingToolList[] = [];
  for (const [retiredKey, until] of retired)
    if (until <= now) retired.delete(retiredKey);
  for (const [pendingKey, entry] of pending)
    if (entry.expires <= now) {
      pending.delete(pendingKey);
      retired.set(pendingKey, now + RETIRED_TOOL_LIST_TTL_MS);
      if (retired.size > MAX_RETIRED_TOOL_LISTS) {
        const oldest = retired.keys().next().value;
        if (oldest !== undefined) retired.delete(oldest);
      }
      expired.push(entry);
    }
  return expired;
}

function admitToolList(
  params: unknown,
  id: string | number | null,
  lists: ToolLists,
  expired: PendingToolList[],
): 'admitted' | 'invalid' | 'refused' {
  const cursor = isRecord(params) ? params.cursor : undefined;
  if (id === null || (cursor !== undefined && typeof cursor !== 'string'))
    return 'invalid';
  if (
    String(id).length > MAX_TOOL_LIST_ID_CHARS ||
    (cursor?.length ?? 0) > MAX_TOOL_LIST_CURSOR_CHARS
  )
    return 'refused';
  const { pending, retired } = lists;
  const key = requestKey(id);
  const now = Date.now();
  expired.push(...expireToolLists(lists, now));
  if (
    pending.has(key) ||
    retired.has(key) ||
    pending.size >= MAX_PENDING_TOOL_LISTS
  )
    return 'refused';
  pending.set(key, {
    ...(typeof cursor === 'string' ? { cursor } : {}),
    expires: now + PENDING_TOOL_LIST_TTL_MS,
  });
  return 'admitted';
}

async function rewriteToolList(
  frame: Buffer,
  { pending, retired }: ToolLists,
  transform: CodexStdioMcpToolListTransform,
  reader: string,
): Promise<Buffer | string> {
  let message: unknown;
  try {
    message = JSON.parse(frame.toString('utf8'));
  } catch {
    return frame;
  }
  if (
    !isRecord(message) ||
    'method' in message ||
    (typeof message.id !== 'string' && typeof message.id !== 'number')
  )
    return frame;
  const key = requestKey(message.id);
  const entry = pending.get(key);
  if (entry === undefined) {
    if (
      retired.has(key) &&
      isRecord(message.result) &&
      Array.isArray(message.result.tools)
    )
      return unusableToolList(message.id);
    return frame;
  }
  const cursor = entry.cursor;
  pending.delete(key);
  const ticket = await entry.ticket;
  if (entry.expires <= Date.now()) {
    await notifyList(transform, {
      ...(cursor === undefined ? {} : { cursor }),
      reader,
      failed: true,
      ticket,
    });
    return isRecord(message.result) && Array.isArray(message.result.tools)
      ? unusableToolList(message.id)
      : frame;
  }
  if (!('result' in message)) {
    await notifyList(transform, {
      ...(cursor === undefined ? {} : { cursor }),
      reader,
      failed: true,
      ticket,
    });
    return frame;
  }
  try {
    const result = await transform({
      ...(cursor === undefined ? {} : { cursor }),
      result: message.result,
      reader,
      ticket,
    });
    return JSON.stringify({ ...message, result }) + '\n';
  } catch {
    return unusableToolList(message.id);
  }
}

function unusableToolList(id: string | number): string {
  return (
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'The MCP tool list could not be prepared for this session.',
      },
    }) + '\n'
  );
}

function validArguments(value: unknown, listTransform: boolean): boolean {
  return (
    value === undefined || isRecord(value) || (listTransform && value === null)
  );
}

export async function relayGovernedMcpStdio(options: {
  input: Readable;
  upstreamInput: Writable;
  upstreamOutput: Readable;
  output: Writable;
  gate?: CodexStdioMcpToolCallGate;
  toolCallTransform?: CodexStdioMcpToolCallTransform;
  toolListTransform?: CodexStdioMcpToolListTransform;
  signal: AbortSignal;
}): Promise<void> {
  const { input, upstreamInput, upstreamOutput, output, gate, signal } =
    options;
  const transform = options.toolListTransform;
  const toolLists: ToolLists = { pending: new Map(), retired: new Map() };
  const pendingToolLists = toolLists.pending;
  const reader = randomUUID();
  const notifyExpired = (expired: readonly PendingToolList[]): void => {
    if (!transform) return;
    for (const entry of expired)
      void (async (): Promise<void> => {
        await notifyList(transform, {
          ...(entry.cursor === undefined ? {} : { cursor: entry.cursor }),
          reader,
          failed: true,
          ticket: await entry.ticket,
        });
      })();
  };
  let sweep: NodeJS.Timeout | undefined;
  const scheduleSweep = (): void => {
    if (sweep || !transform) return;
    let next = Infinity;
    for (const entry of toolLists.pending.values())
      next = Math.min(next, entry.expires);
    for (const until of toolLists.retired.values())
      next = Math.min(next, until);
    if (next === Infinity) return;
    sweep = setTimeout(
      () => {
        sweep = undefined;
        notifyExpired(expireToolLists(toolLists, Date.now()));
        scheduleSweep();
      },
      Math.max(0, next - Date.now()) + 1,
    );
    sweep.unref();
  };
  const source = frames(input)[Symbol.asyncIterator]();
  const ahead: IteratorResult<Buffer>[] = [];
  let aheadBytes = 0;
  let reading: Promise<IteratorResult<Buffer>> | undefined;
  const nextFrame = (): Promise<IteratorResult<Buffer>> => {
    const queued = ahead.shift();
    if (queued) {
      if (!queued.done) aheadBytes -= queued.value.length;
      return Promise.resolve(queued);
    }
    const pending = reading ?? source.next();
    reading = undefined;
    return pending;
  };
  const answerUnlessCancelled = async <T>(
    requestId: string | number,
    work: Promise<T>,
  ): Promise<{ readonly value: T; readonly cancelled: boolean }> => {
    let settled = false;
    const finished = work.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    while (!settled && aheadBytes <= MAX_READ_AHEAD_BYTES) {
      reading ??= source.next();
      const read = await Promise.race([
        reading.then((frame) => ({ frame })),
        finished.then(() => undefined),
      ]);
      if (!read) break;
      reading = undefined;
      ahead.push(read.frame);
      if (read.frame.done) break;
      aheadBytes += read.frame.value.length;
    }
    const value = await work;
    const at = ahead.findIndex(
      (frame) => !frame.done && cancels(frame.value, requestId),
    );
    if (at === -1) return { value, cancelled: false };
    const [consumed] = ahead.splice(at, 1);
    if (consumed && !consumed.done) aheadBytes -= consumed.value.length;
    return { value, cancelled: true };
  };
  const requests = async (): Promise<void> => {
    try {
      for (;;) {
        const next = await nextFrame();
        if (next.done) break;
        const frame = next.value;
        signal.throwIfAborted();
        if (!frame.toString('utf8').trim()) continue;
        let request: unknown;
        try {
          request = JSON.parse(frame.toString('utf8'));
        } catch {
          request = null;
        }
        let invalid = !isRecord(request) || request.jsonrpc !== '2.0';
        let allowed: boolean | string = !invalid;
        const id =
          isRecord(request) &&
          (typeof request.id === 'string' ||
            (typeof request.id === 'number' && Number.isFinite(request.id)))
            ? request.id
            : null;
        let wire: Buffer | string = frame;
        if (
          isRecord(request) &&
          request.method === 'tools/call' &&
          options.toolCallTransform
        ) {
          allowed = false;
          if (gate) {
            const translation = prepareTranslatedToolCall(
              request,
              options.toolCallTransform,
              transform !== undefined,
            );
            const searching =
              id !== null &&
              isRecord(request.params) &&
              request.params.name === 'tool_search';
            const { value: prepared, cancelled } = searching
              ? await answerUnlessCancelled(id, translation)
              : { value: await translation, cancelled: false };
            signal.throwIfAborted();
            if (cancelled) continue;
            invalid = prepared.kind === 'invalid';
            if (prepared.kind === 'local') {
              await writeFrame(
                output,
                (prepared.current && !prepared.current()
                  ? JSON.stringify({
                      jsonrpc: '2.0',
                      id,
                      error: {
                        code: -32000,
                        message: 'Selected MCP route is unavailable.',
                      },
                    })
                  : prepared.body) + '\n',
                signal,
              );
              continue;
            }
            if (prepared.kind === 'forward') {
              wire = prepared.body + '\n';
              request = prepared.request;
              allowed = await approved(
                gate,
                prepared.target.name,
                prepared.target.arguments,
                signal,
              );
            }
          }
        } else if (isRecord(request) && request.method === 'tools/call') {
          const params = request.params;
          invalid ||=
            id === null ||
            !isRecord(params) ||
            typeof params.name !== 'string' ||
            !params.name.trim() ||
            !validArguments(params.arguments, transform !== undefined);
          allowed =
            !invalid &&
            isRecord(params) &&
            typeof params.name === 'string' &&
            gate !== undefined &&
            (await approved(gate, params.name, params.arguments ?? {}, signal));
        } else if (
          transform &&
          !invalid &&
          isRecord(request) &&
          request.method === 'tools/list'
        ) {
          const expired: PendingToolList[] = [];
          const decided = admitToolList(request.params, id, toolLists, expired);
          notifyExpired(expired);
          scheduleSweep();
          invalid = decided === 'invalid';
          allowed = decided === 'admitted';
          const entry =
            decided === 'admitted' && id !== null
              ? pendingToolLists.get(requestKey(id))
              : undefined;
          if (entry)
            entry.ticket = notifyList(transform, {
              ...(entry.cursor === undefined ? {} : { cursor: entry.cursor }),
              reader,
              requested: true,
            });
        }
        signal.throwIfAborted();
        if (allowed === true) await writeFrame(upstreamInput, wire, signal);
        else
          await writeFrame(
            output,
            JSON.stringify(
              typeof allowed === 'string'
                ? {
                    jsonrpc: '2.0',
                    id,
                    result: {
                      content: [{ type: 'text', text: allowed }],
                      isError: true,
                    },
                  }
                : {
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: invalid ? -32600 : -32000,
                      message: invalid
                        ? 'Invalid MCP request.'
                        : isRecord(request) && request.method === 'tools/list'
                          ? 'The MCP tool list request was not accepted.'
                          : 'The MCP tool call was not approved.',
                    },
                  },
            ) + '\n',
            signal,
          );
      }
      upstreamInput.end();
    } finally {
      void source.return(undefined).catch(() => undefined);
    }
  };
  const responses = async (): Promise<void> => {
    for await (const upstreamFrame of frames(upstreamOutput)) {
      const frame =
        transform && (pendingToolLists.size > 0 || toolLists.retired.size > 0)
          ? await rewriteToolList(upstreamFrame, toolLists, transform, reader)
          : upstreamFrame;
      await writeFrame(output, frame, signal);
    }
    output.end();
  };
  const ignoreError = (): void => undefined;
  upstreamOutput.once('error', ignoreError);
  try {
    await Promise.all([requests(), responses()]);
  } finally {
    clearTimeout(sweep);
    upstreamOutput.removeListener('error', ignoreError);
    if (transform)
      await notifyList(transform, { reader, failed: true, closed: true });
  }
}
