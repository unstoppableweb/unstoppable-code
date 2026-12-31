import type { IncomingMessage, ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { isRecord } from '../lib/type-guards';

const MAX_TOOL_LIST_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_TOOL_LISTS = 64;
const PENDING_TOOL_LIST_TTL_MS = 60_000;
const MAX_RETIRED_TOOL_LISTS = 256;
const RETIRED_TOOL_LIST_TTL_MS = 10 * 60_000;
const MAX_REPLAY_PAGE_BYTES = 64 * 1024;
const MAX_REPLAY_BYTES = 1024 * 1024;
export const MAX_TOOL_LIST_ID_CHARS = 256;
export const MAX_TOOL_LIST_CURSOR_CHARS = 16 * 1024;

type Rewrite = (page: {
  cursor?: string;
  result: unknown;
  failed?: boolean;
  ticket?: unknown;
  grant?: number;
}) => unknown;

export type McpProxiedToolListTransform = (page: {
  proxyUrl: string;
  cursor?: string;
  result: unknown;
  reader?: string;
  failed?: boolean;
  closed?: boolean;
  grant?: number;
  requested?: boolean;
  ticket?: unknown;
}) => unknown;

export async function notifyToolListFailure(
  rewrite: Rewrite,
  request: ToolListRequest,
): Promise<void> {
  try {
    await rewrite({
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      result: undefined,
      failed: true,
      ticket: await request.ticket,
      ...(request.grant === undefined ? {} : { grant: request.grant }),
    });
  } catch {}
}

export interface ToolListRequest {
  readonly id: string | number;
  readonly cursor?: string;
  readonly ticket?: unknown;
  readonly grant?: number;
}

function requestKey(session: string, id: string | number): string {
  return `${session}\0${typeof id}:${String(id)}`;
}

export class PendingToolLists {
  private readonly entries = new Map<
    string,
    {
      request: ToolListRequest;
      expires: number;
      session: string;
      postOnly?: true;
    }
  >();
  private readonly retired = new Map<
    string,
    { session: string; until: number; request: ToolListRequest }
  >();
  private readonly answered = new Map<
    string,
    {
      session: string;
      until: number;
      request: ToolListRequest;
      page?: { readonly result: unknown; readonly bytes: number };
      bytes: number;
    }
  >();
  private replayBytes = 0;
  private closed = false;

  constructor(
    private readonly now: () => number = (): number => Date.now(),
    private readonly expired?: (
      session: string,
      request: ToolListRequest,
    ) => void,
  ) {}

  add(
    session: string,
    request: ToolListRequest,
  ): 'added' | 'duplicate' | 'full' {
    if (this.closed) return 'full';
    this.expire();
    const key = requestKey(session, request.id);
    const reused =
      session === '' && !this.entries.has(key) && this.retired.has(key);
    if (this.entries.has(key) || (this.retired.has(key) && !reused))
      return 'duplicate';
    if (this.entries.size >= MAX_PENDING_TOOL_LISTS) return 'full';
    this.forget(key);
    this.entries.set(key, {
      request,
      session,
      expires: this.now() + PENDING_TOOL_LIST_TTL_MS,
      ...(reused ? { postOnly: true as const } : {}),
    });
    this.schedule();
    return 'added';
  }

  private sweep?: NodeJS.Timeout;

  private schedule(): void {
    if (
      this.closed ||
      this.sweep ||
      (this.entries.size === 0 &&
        this.retired.size === 0 &&
        this.answered.size === 0)
    )
      return;
    let next = Infinity;
    for (const entry of this.entries.values())
      next = Math.min(next, entry.expires);
    for (const record of this.retired.values())
      next = Math.min(next, record.until);
    for (const record of this.answered.values())
      next = Math.min(next, record.until);
    this.sweep = setTimeout(
      () => {
        this.sweep = undefined;
        this.expire();
        this.schedule();
      },
      Math.max(0, next - this.now()) + 1,
    );
    this.sweep.unref();
  }

  attach(session: string, request: ToolListRequest): void {
    const entry = this.entries.get(requestKey(session, request.id));
    if (entry) entry.request = request;
  }

  take(
    session: string,
    id: string | number,
    own?: ToolListRequest,
  ): ToolListRequest | 'expired' | { readonly replay: unknown } | undefined {
    if (this.closed) return 'expired';
    this.expire();
    const key = requestKey(session, id);
    const entry = this.entries.get(key);
    const answered = this.answered.get(key);
    if (own !== undefined && own.id === id) {
      if (entry?.request === own) {
        this.entries.delete(key);
        return own;
      }
      if (answered?.request === own)
        return answered.page ? { replay: answered.page.result } : 'expired';
      return 'expired';
    }
    if (entry?.postOnly) return 'expired';
    this.entries.delete(key);
    if (entry) return entry.request;
    if (answered)
      return answered.page ? { replay: answered.page.result } : 'expired';
    return this.retired.has(key) ? 'expired' : undefined;
  }

  remember(session: string, request: ToolListRequest, result: unknown): void {
    let bytes = Infinity;
    try {
      bytes = Buffer.byteLength(JSON.stringify(result) ?? '');
    } catch {}
    this.record(
      session,
      request,
      bytes <= MAX_REPLAY_PAGE_BYTES ? { result, bytes } : undefined,
    );
  }

  refuseReplays(session: string, request: ToolListRequest): void {
    this.record(session, request, undefined);
  }

  private record(
    session: string,
    request: ToolListRequest,
    page: { readonly result: unknown; readonly bytes: number } | undefined,
  ): void {
    const key = requestKey(session, request.id);
    this.forget(key);
    const bytes =
      Buffer.byteLength(key) + Buffer.byteLength(request.cursor ?? '');
    this.answered.set(key, {
      session,
      request,
      bytes,
      ...(page ? { page } : {}),
      until: this.now() + RETIRED_TOOL_LIST_TTL_MS,
    });
    this.replayBytes += bytes + (page?.bytes ?? 0);
    for (const [kept, record] of this.answered) {
      if (this.replayBytes <= MAX_REPLAY_BYTES || kept === key) break;
      if (!record.page) continue;
      this.replayBytes -= record.page.bytes;
      delete record.page;
    }
    while (
      this.answered.size > MAX_RETIRED_TOOL_LISTS ||
      (this.replayBytes > MAX_REPLAY_BYTES && this.answered.size > 1)
    ) {
      const oldest = this.answered.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    const added = this.answered.get(key);
    if (this.replayBytes > MAX_REPLAY_BYTES && added?.page) {
      this.replayBytes -= added.page.bytes;
      delete added.page;
    }
    this.schedule();
  }

  private forget(key: string): void {
    const record = this.answered.get(key);
    if (record) this.replayBytes -= record.bytes + (record.page?.bytes ?? 0);
    this.answered.delete(key);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.sweep);
    this.sweep = undefined;
    this.entries.clear();
    this.retired.clear();
    this.answered.clear();
    this.replayBytes = 0;
  }

  holds(session: string, request: ToolListRequest): boolean {
    return (
      this.entries.get(requestKey(session, request.id))?.request === request
    );
  }

  drop(session: string, request: ToolListRequest): void {
    const key = requestKey(session, request.id);
    if (this.entries.get(key)?.request === request) this.entries.delete(key);
  }

  retire(session: string, request: ToolListRequest): void {
    const key = requestKey(session, request.id);
    const entry = this.entries.get(key);
    if (entry?.request !== request) return;
    this.entries.delete(key);
    this.keepRetired(key, entry.session, entry.request);
    this.schedule();
  }

  private keepRetired(
    key: string,
    session: string,
    request: ToolListRequest,
  ): void {
    this.retired.set(key, {
      session,
      until: this.now() + RETIRED_TOOL_LIST_TTL_MS,
      request,
    });
    if (this.retired.size > MAX_RETIRED_TOOL_LISTS) {
      const oldest = this.retired.keys().next().value;
      if (oldest !== undefined) this.retired.delete(oldest);
    }
  }

  endSession(session: string): void {
    for (const [key, entry] of this.entries)
      if (entry.session === session) {
        this.entries.delete(key);
        this.keepRetired(key, entry.session, entry.request);
      }
    this.schedule();
  }

  hasPending(): boolean {
    return (
      this.closed ||
      this.entries.size > 0 ||
      this.retired.size > 0 ||
      this.answered.size > 0
    );
  }

  private expire(): void {
    const now = this.now();
    for (const [key, record] of this.retired)
      if (record.until <= now) this.retired.delete(key);
    for (const [key, record] of this.answered)
      if (record.until <= now) this.forget(key);
    for (const [key, entry] of this.entries)
      if (entry.expires <= now) {
        this.entries.delete(key);
        this.keepRetired(key, entry.session, entry.request);
        this.expired?.(entry.session, entry.request);
      }
  }
}

export function toolListRequest(
  body: string,
): ToolListRequest | 'refuse' | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const isList = (value: unknown): value is Record<string, unknown> =>
    isRecord(value) && value.method === 'tools/list';
  if (Array.isArray(parsed)) return parsed.some(isList) ? 'refuse' : undefined;
  if (!isList(parsed)) return undefined;
  const id = parsed.id;
  const cursor = isRecord(parsed.params) ? parsed.params.cursor : undefined;
  if (
    (typeof id !== 'string' && typeof id !== 'number') ||
    (cursor !== undefined && typeof cursor !== 'string') ||
    String(id).length > MAX_TOOL_LIST_ID_CHARS ||
    (cursor?.length ?? 0) > MAX_TOOL_LIST_CURSOR_CHARS
  )
    return 'refuse';
  return typeof cursor === 'string' ? { id, cursor } : { id };
}

export interface SessionToolLists {
  readonly lists: PendingToolLists;
  readonly session: string;
  readonly own?: ToolListRequest;
}

async function rewriteMessage(
  message: unknown,
  pending: SessionToolLists,
  rewrite: Rewrite,
): Promise<unknown> {
  if (
    !isRecord(message) ||
    'method' in message ||
    (typeof message.id !== 'string' && typeof message.id !== 'number')
  )
    return message;
  const request = pending.lists.take(pending.session, message.id, pending.own);
  if (request === undefined) return message;
  if (typeof request === 'object' && 'replay' in request)
    return isRecord(message.result) && Array.isArray(message.result.tools)
      ? { ...message, result: request.replay }
      : message;
  if (request === 'expired')
    return isRecord(message.result) && Array.isArray(message.result.tools)
      ? unusableAnswer(message.id)
      : message;
  if (!('result' in message)) {
    await notifyToolListFailure(rewrite, request);
    return message;
  }
  try {
    const result = await rewrite({
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      result: message.result,
      ticket: await request.ticket,
      ...(request.grant === undefined ? {} : { grant: request.grant }),
    });
    pending.lists.remember(pending.session, request, result);
    return { ...message, result };
  } catch {
    pending.lists.refuseReplays(pending.session, request);
    return unusableAnswer(message.id);
  }
}

function unusableAnswer(id: string | number): unknown {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32603,
      message: 'The MCP tool list could not be prepared for this session.',
    },
  };
}

const REFUSED_BATCH = {
  jsonrpc: '2.0',
  id: null,
  error: {
    code: -32603,
    message: 'The MCP tool list could not be prepared for this session.',
  },
} as const;

const serializedBytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Infinity;
  }
};

async function rewriteMessages(
  message: unknown,
  pending: SessionToolLists,
  rewrite: Rewrite,
): Promise<unknown> {
  if (!Array.isArray(message)) return rewriteMessage(message, pending, rewrite);
  const seen = new Set<string>();
  for (const item of message)
    if (
      isRecord(item) &&
      !('method' in item) &&
      (typeof item.id === 'string' || typeof item.id === 'number')
    ) {
      const key = `${typeof item.id}:${String(item.id)}`;
      if (seen.has(key)) return REFUSED_BATCH;
      seen.add(key);
    }
  const rewritten = await Promise.all(
    message.map((item) => rewriteMessage(item, pending, rewrite)),
  );
  if (serializedBytes(rewritten) <= MAX_TOOL_LIST_BYTES) return rewritten;
  const refused = rewritten.map((item, index) => {
    const original: unknown = message[index];
    return item !== original &&
      isRecord(original) &&
      (typeof original.id === 'string' || typeof original.id === 'number')
      ? unusableAnswer(original.id)
      : item;
  });
  return serializedBytes(refused) <= MAX_TOOL_LIST_BYTES
    ? refused
    : REFUSED_BATCH;
}

async function rewriteEvent(
  lines: readonly string[],
  pending: SessionToolLists,
  rewrite: Rewrite,
): Promise<string> {
  const original = `${lines.join('\n')}\n\n`;
  if (!pending.lists.hasPending()) return original;
  const data = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5));
  if (data.length === 0) return original;
  let message: unknown;
  try {
    message = JSON.parse(data.join('\n'));
  } catch {
    return original;
  }
  const rewritten = await rewriteMessages(message, pending, rewrite);
  if (
    rewritten === message ||
    (Array.isArray(message) &&
      Array.isArray(rewritten) &&
      rewritten.every((item, index) => item === message[index]))
  )
    return original;
  const kept = lines.filter((line) => !line.startsWith('data:'));
  return `${[...kept, `data: ${JSON.stringify(rewritten)}`].join('\n')}\n\n`;
}

export async function relayToolList(
  upstream: IncomingMessage,
  res: ServerResponse,
  headers: Record<string, string | string[]>,
  lists: SessionToolLists,
  rewrite: Rewrite,
  own?: ToolListRequest,
): Promise<void> {
  const status = upstream.statusCode ?? 502;
  const encoding = String(upstream.headers['content-encoding'] ?? 'identity');
  if (status >= 200 && status < 300 && encoding !== 'identity') {
    upstream.destroy();
    if (own) {
      await notifyToolListFailure(rewrite, own);
      answerUnusable(res, own, 'The MCP tool list was compressed.');
    } else res.destroy();
    return;
  }
  const contentType = String(upstream.headers['content-type'] ?? '');
  const stream = contentType.includes('text/event-stream');
  if (status < 200 || status >= 300 || (!stream && !own)) {
    if (own && (status < 200 || status >= 300))
      await notifyToolListFailure(rewrite, own);
    res.writeHead(status, upstream.statusMessage, headers);
    upstream.pipe(res);
    return;
  }
  const rewrittenHeaders = Object.fromEntries(
    Object.entries(headers).filter(([name]) => name !== 'transfer-encoding'),
  );
  const head = (): void => {
    res.writeHead(status, upstream.statusMessage, rewrittenHeaders);
  };
  const answering: SessionToolLists = own ? { ...lists, own } : lists;
  let relayed: Awaited<ReturnType<typeof relayJson>>;
  try {
    relayed = stream
      ? await relayEventStream(upstream, res, head, answering, rewrite)
      : await relayJson(upstream, res, head, answering, rewrite);
  } catch (error) {
    if (own) await notifyToolListFailure(rewrite, own);
    throw error;
  }
  if (
    own &&
    (relayed !== 'done' ||
      (status !== 202 && lists.lists.holds(lists.session, own)))
  )
    await notifyToolListFailure(rewrite, own);
  if (relayed === 'too-large')
    answerFailed(upstream, res, own, 'The MCP tool list is too large.');
  else if (relayed === 'closed-early')
    answerFailed(
      upstream,
      res,
      own,
      'The MCP server closed the tool list early.',
    );
}

function answerFailed(
  upstream: IncomingMessage,
  res: ServerResponse,
  own: ToolListRequest | undefined,
  message: string,
): void {
  upstream.destroy();
  if (res.headersSent || res.destroyed || !own) {
    res.destroy();
    return;
  }
  answerUnusable(res, own, message);
}

function answerUnusable(
  res: ServerResponse,
  own: ToolListRequest,
  message: string,
): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: own.id,
      error: { code: -32603, message },
    }),
  );
}

async function rewriteJsonBody(
  text: string,
  lists: SessionToolLists,
  rewrite: Rewrite,
): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  return JSON.stringify(await rewriteMessages(parsed, lists, rewrite));
}

async function relayJson(
  upstream: IncomingMessage,
  res: ServerResponse,
  head: () => void,
  lists: SessionToolLists,
  rewrite: Rewrite,
): Promise<'done' | 'too-large' | 'closed-early' | 'abandoned'> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of upstream) {
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > MAX_TOOL_LIST_BYTES) return 'too-large';
      chunks.push(buffer);
    }
  } catch {
    return 'closed-early';
  }
  if (!upstream.complete) return 'closed-early';
  if (res.destroyed) return 'abandoned';
  const body = await rewriteJsonBody(
    Buffer.concat(chunks).toString('utf8'),
    lists,
    rewrite,
  );
  if (res.destroyed) return 'abandoned';
  head();
  res.end(body);
  return 'done';
}

function write(res: ServerResponse, chunk: string): Promise<void> {
  if (res.write(chunk) || res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

class EventAssembler {
  private partial: string[] = [];
  private partialBytes = 0;
  private skipLineFeed = false;
  private lines: string[] = [];
  private bytes = 0;

  constructor(
    private readonly res: ServerResponse,
    private readonly lists: SessionToolLists,
    private readonly rewrite: Rewrite,
  ) {}

  async push(text: string, final = false): Promise<boolean> {
    let next = text;
    if (next && this.skipLineFeed) {
      this.skipLineFeed = false;
      if (next.startsWith('\n')) next = next.slice(1);
    }
    if (next.endsWith('\r')) this.skipLineFeed = true;
    const parts = next.split(/\r\n|\r|\n/);
    const last = parts.pop() ?? '';
    for (const [index, part] of parts.entries())
      await this.line(index === 0 ? this.takePartial() + part : part);
    if (last) {
      this.partial.push(last);
      this.partialBytes += Buffer.byteLength(last);
    }
    if (final) {
      this.takePartial();
      this.lines = [];
      this.bytes = 0;
    }
    return this.bytes + this.partialBytes <= MAX_TOOL_LIST_BYTES;
  }

  private takePartial(): string {
    const text = this.partial.join('');
    this.partial = [];
    this.partialBytes = 0;
    return text;
  }

  private async line(line: string): Promise<void> {
    if (line !== '') {
      this.lines.push(line);
      this.bytes += Buffer.byteLength(line) + 1;
      return;
    }
    await this.flush();
  }

  async flush(): Promise<void> {
    const lines = this.lines;
    this.lines = [];
    this.bytes = 0;
    if (lines.length > 0)
      await write(
        this.res,
        await rewriteEvent(lines, this.lists, this.rewrite),
      );
  }
}

async function relayEventStream(
  upstream: IncomingMessage,
  res: ServerResponse,
  head: () => void,
  lists: SessionToolLists,
  rewrite: Rewrite,
): Promise<'done' | 'too-large' | 'abandoned'> {
  head();
  res.once('close', () => {
    if (!upstream.complete) upstream.destroy();
  });
  const decoder = new StringDecoder('utf8');
  const events = new EventAssembler(res, lists, rewrite);
  for await (const chunk of upstream) {
    if (res.destroyed) {
      upstream.destroy();
      return 'abandoned';
    }
    const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
    if (!(await events.push(text))) return 'too-large';
  }
  if (!upstream.complete)
    throw new Error('The MCP server closed the response early.');
  await events.push(decoder.end(), true);
  res.end();
  return 'done';
}
