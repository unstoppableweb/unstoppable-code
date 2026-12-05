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
import type { McpAvailabilityObserver } from './mcp-availability-observer';

/** A refusal whose text the caller may read; `false` uses the generic denial. */
export interface McpToolCallRefusal {
  readonly refusal: string;
}

export type CodexStdioMcpToolCallGate = (call: {
  toolName: string;
  arguments: unknown;
  signal: AbortSignal;
}) => Promise<boolean | McpToolCallRefusal>;

/**
 * Rewrites one `tools/list` result page before the caller receives it. A
 * throw answers that request with an error instead of the upstream list.
 * `reader` is fixed for one relayed connection. Notices carry no result and
 * never change what the caller receives: `requested` reports a list request
 * as it is forwarded and returns a ticket, which the page or failure that
 * answers it carries as `ticket`; `failed` reports a list that ended without
 * a page, and `closed` the connection closing.
 */
export type CodexStdioMcpToolListTransform = (page: {
  cursor?: string;
  result: unknown;
  reader?: string;
  failed?: boolean;
  closed?: boolean;
  requested?: boolean;
  ticket?: unknown;
}) => unknown;

/** Sends a notice; its failure never changes what the caller receives. */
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
/** How long an unanswered list keeps its slot, matching the HTTP proxy. */
const PENDING_TOOL_LIST_TTL_MS = 60_000;
/**
 * How many expired requests one connection remembers, and for how long, so a
 * late answer is refused instead of relayed unrewritten.
 */
const MAX_RETIRED_TOOL_LISTS = 256;
/** Longest list request id and cursor a connection tracks. */
const MAX_TOOL_LIST_ID_CHARS = 256;
const MAX_TOOL_LIST_CURSOR_CHARS = 16 * 1024;
const RETIRED_TOOL_LIST_TTL_MS = 10 * 60_000;

/** Lists one connection forwarded: pending, and expired unanswered. */
interface ToolLists {
  readonly pending: Map<string, PendingToolList>;
  /** Expired request keys, until each record ages out. */
  readonly retired: Map<string, number>;
}

interface PendingToolList {
  readonly cursor?: string;
  readonly expires: number;
  /** The ticket the transform issued as the request was forwarded. */
  ticket?: Promise<unknown>;
}

// Match the HTTP MCP proxy's request bound. JSONL framing also prevents a denied
// response from being inserted halfway through an upstream response.
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

/** Client frames read ahead while a local search is answered, at most. */
const MAX_READ_AHEAD_BYTES = 2 * MAX_FRAME_BYTES;

/** True when `frame` is an MCP cancellation of the request `id`. */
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

/** `true` allows; a string is the refusal text; `false` is the generic denial. */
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
    // Exceptions and rejected approvals never cross the untrusted transport.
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

/**
 * Moves requests past their deadline from pending to retired and returns
 * them, each once, so whatever waited on them can end. Ages out old records.
 */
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
      // Past the bound the oldest record is forgotten first.
      if (retired.size > MAX_RETIRED_TOOL_LISTS) {
        const oldest = retired.keys().next().value;
        if (oldest !== undefined) retired.delete(oldest);
      }
      expired.push(entry);
    }
  return expired;
}

/**
 * Records a `tools/list` request whose answer the relay must rewrite. Only an
 * answerable list (with an id) can be rewritten before it reaches the caller.
 */
function admitToolList(
  params: unknown,
  id: string | number | null,
  lists: ToolLists,
  expired: PendingToolList[],
): 'admitted' | 'invalid' | 'refused' {
  const cursor = isRecord(params) ? params.cursor : undefined;
  if (id === null || (cursor !== undefined && typeof cursor !== 'string'))
    return 'invalid';
  // Pending and expired records keep the id and cursor: both are bounded,
  // as the HTTP proxy bounds them.
  if (
    String(id).length > MAX_TOOL_LIST_ID_CHARS ||
    (cursor?.length ?? 0) > MAX_TOOL_LIST_CURSOR_CHARS
  )
    return 'refused';
  const { pending, retired } = lists;
  const key = requestKey(id);
  const now = Date.now();
  expired.push(...expireToolLists(lists, now));
  // While an expired request is remembered its id is not reused: one stream
  // carries every answer, so a late one could not be told from a newer one.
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

/** Applies the transform to the response of a pending `tools/list` request. */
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
    // A list answering a request that already expired unanswered has no page
    // to become: it is refused, not relayed unrewritten. Any other answer
    // under a reused id passes.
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
  // Its deadline passed before the sweep reached it: it expires now, once,
  // and its answer is refused as any late answer is.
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

/**
 * MCP `arguments` is an optional object. A route that rewrites tool lists
 * (Antigravity) also reads `null` as no arguments, as its HTTP proxy route
 * does; other harnesses keep refusing it. The frame is forwarded as sent.
 */
function validArguments(value: unknown, listTransform: boolean): boolean {
  return (
    value === undefined || isRecord(value) || (listTransform && value === null)
  );
}

/** Only explicit selected routes use this gate; ordinary chat relays stay raw. */
export async function relayGovernedMcpStdio(options: {
  input: Readable;
  upstreamInput: Writable;
  upstreamOutput: Readable;
  output: Writable;
  gate?: CodexStdioMcpToolCallGate;
  toolCallTransform?: CodexStdioMcpToolCallTransform;
  toolListTransform?: CodexStdioMcpToolListTransform;
  observer?: McpAvailabilityObserver;
  signal: AbortSignal;
}): Promise<void> {
  const { input, upstreamInput, upstreamOutput, output, gate, signal } =
    options;
  const transform = options.toolListTransform;
  const toolLists: ToolLists = { pending: new Map(), retired: new Map() };
  const pendingToolLists = toolLists.pending;
  const reader = randomUUID();
  // An expired request was never answered: retire what waited on it.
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
  // Expires unanswered requests on time, not only when another list arrives.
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
  // Client frames, with any read ahead while a search was being answered.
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
  // A local search is answered here, so its cancellation is too: frames
  // sent while it is being answered are read ahead (kept in order, and
  // bounded), and a cancellation of it is consumed and its answer withheld.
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
            // The client cancelled it: nothing is answered or forwarded.
            if (cancelled) continue;
            invalid = prepared.kind === 'invalid';
            if (prepared.kind === 'local') {
              // Still current as it is written, or withheld as unavailable.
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
            // Missing approval must fail closed even for a malformed caller.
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
          // Ordered by when the list was asked for, not when it is answered.
          if (entry)
            entry.ticket = notifyList(transform, {
              ...(entry.cursor === undefined ? {} : { cursor: entry.cursor }),
              reader,
              requested: true,
            });
        }
        signal.throwIfAborted();
        if (allowed === true) {
          options.observer?.request(request);
          await writeFrame(upstreamInput, wire, signal);
        } else
          await writeFrame(
            output,
            JSON.stringify(
              // A gate's refusal text is a tool result the model reads, the same
              // shape the HTTP proxy answers; other denials stay protocol errors.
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
      // As a for-await loop would: an early exit closes the client reader.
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
      if (options.observer) {
        try {
          const message: unknown = JSON.parse(
            typeof frame === 'string' ? frame : frame.toString('utf8'),
          );
          options.observer.response(message);
        } catch {
          /* Invalid traffic cannot establish readiness. */
        }
      }
    }
    output.end();
  };
  const closeObserver = (): void => options.observer?.close();
  // The request stream can remain open after the server disconnects or the
  // owner cancels. Readiness must not wait for both relay loops to settle.
  upstreamOutput.once('end', closeObserver);
  upstreamOutput.once('close', closeObserver);
  upstreamOutput.once('error', closeObserver);
  signal.addEventListener('abort', closeObserver, { once: true });
  if (signal.aborted) closeObserver();
  try {
    await Promise.all([requests(), responses()]);
  } finally {
    clearTimeout(sweep);
    upstreamOutput.removeListener('end', closeObserver);
    upstreamOutput.removeListener('close', closeObserver);
    upstreamOutput.removeListener('error', closeObserver);
    signal.removeEventListener('abort', closeObserver);
    closeObserver();
    // This connection's traversals cannot continue.
    if (transform)
      await notifyList(transform, { reader, failed: true, closed: true });
  }
}
