import type { IncomingMessage, ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { isRecord } from './integration-http';

/**
 * Bound for one buffered JSON answer, or for one SSE event; an event stream as
 * a whole is not capped, only each event in it. Matches the OpenCode discovery
 * catalog bound. The stdio relay frames messages at 2 MiB.
 */
const MAX_TOOL_LIST_BYTES = 8 * 1024 * 1024;
/** Unanswered list requests one route may hold, and how long each may wait. */
const MAX_PENDING_TOOL_LISTS = 64;
const PENDING_TOOL_LIST_TTL_MS = 60_000;
/**
 * How many expired requests one route remembers, and for how long, so a late
 * answer is refused instead of relayed unrewritten.
 */
const MAX_RETIRED_TOOL_LISTS = 256;
const RETIRED_TOOL_LIST_TTL_MS = 10 * 60_000;
/**
 * Bounds on the rewritten pages kept for replay: one page, and all of a
 * route's together. A page past them is remembered without its content, so
 * a replayed copy is refused rather than relayed unrewritten.
 */
const MAX_REPLAY_PAGE_BYTES = 64 * 1024;
const MAX_REPLAY_BYTES = 1024 * 1024;
/**
 * Longest list request id and cursor a route tracks. Every pending, expired
 * and answered record keeps both, so they are bounded at admission.
 */
export const MAX_TOOL_LIST_ID_CHARS = 256;
export const MAX_TOOL_LIST_CURSOR_CHARS = 16 * 1024;

type Rewrite = (page: {
  cursor?: string;
  result: unknown;
  failed?: boolean;
  ticket?: unknown;
  grant?: number;
}) => unknown;

/**
 * Rewrites one `tools/list` result page for the session that owns a gated
 * route. A throw answers that request with an error instead of the list.
 */
export type McpProxiedToolListTransform = (page: {
  proxyUrl: string;
  cursor?: string;
  result: unknown;
  /** The client's MCP session, when the server assigned one. */
  reader?: string;
  /** The list ended without a page; the return value is ignored. */
  failed?: boolean;
  /** With `failed`: the reader's MCP session ended. */
  closed?: boolean;
  /** The route's grant generation when the request was sent. */
  grant?: number;
  /** The list request is being forwarded; returns its ticket. */
  requested?: boolean;
  /** The ticket issued for the request this page or failure answers. */
  ticket?: unknown;
}) => unknown;

/** Reports a list that ended without a page; never changes the answer. */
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
  } catch {
    /* The relay answers as it would without the notice. */
  }
}

export interface ToolListRequest {
  readonly id: string | number;
  readonly cursor?: string;
  /** Issued by the session's list transform as the request was forwarded. */
  readonly ticket?: unknown;
  /**
   * The route's grant generation when the request was forwarded. Its answer
   * carries it, whichever stream delivers that answer.
   */
  readonly grant?: number;
}

function requestKey(session: string, id: string | number): string {
  return `${session}\0${typeof id}:${String(id)}`;
}

/**
 * The `tools/list` requests one gated route has forwarded and not yet seen
 * answered. A server may answer a POST with 202 and deliver the response on
 * the session's GET stream; whichever stream carries a pending id's response
 * has it rewritten. Entries are keyed by the client's MCP session and request
 * id, bounded in number and age, and die with the route.
 */
export class PendingToolLists {
  private readonly entries = new Map<
    string,
    {
      request: ToolListRequest;
      expires: number;
      session: string;
      /**
       * Set on a stateless route's request that reuses a retired id: only
       * its own POST stream may answer it, so no late copy of the earlier
       * request's answer is credited to it.
       */
      postOnly?: true;
    }
  >();
  /** Requests that expired unanswered, by key, until their record ages out. */
  private readonly retired = new Map<
    string,
    { session: string; until: number; request: ToolListRequest }
  >();
  /**
   * Answered requests and the page the client was given for each, until the
   * record ages out: a resumed SSE stream that replays the answer gets that
   * same page, never the upstream list.
   */
  private readonly answered = new Map<
    string,
    {
      session: string;
      until: number;
      request: ToolListRequest;
      /** The page and its size; absent once it no longer fits the bounds. */
      page?: { readonly result: unknown; readonly bytes: number };
      /** What the record itself keeps (its key and cursor), in bytes. */
      bytes: number;
    }
  >();
  private replayBytes = 0;
  /**
   * Set once the route is unregistered: its records are gone, so a relay
   * still open on it refuses every list answer rather than relaying one
   * unrewritten.
   */
  private closed = false;

  /**
   * `expired` hears of each request evicted unanswered, so whatever was
   * waiting on it can end.
   */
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
    // A request racing the route's unregistration is not tracked anew.
    if (this.closed) return 'full';
    this.expire();
    const key = requestKey(session, request.id);
    // While an expired request is remembered its id is not reused, so its
    // late answer on a GET stream cannot be taken for a newer request's. A
    // stateless route (no MCP session) is shared by independent clients, so
    // there the id is reused, answerable only on its own POST, and the
    // retired record stays to refuse every late copy of the earlier answer.
    const reused =
      session === '' && !this.entries.has(key) && this.retired.has(key);
    if (this.entries.has(key) || (this.retired.has(key) && !reused))
      return 'duplicate';
    if (this.entries.size >= MAX_PENDING_TOOL_LISTS) return 'full';
    // The id now names this request; an earlier answer under it is not
    // replayed for it.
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

  /** Expires unanswered requests on time, not only when another arrives. */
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

  /** Replaces an admitted request's record, for example to add its ticket. */
  attach(session: string, request: ToolListRequest): void {
    const entry = this.entries.get(requestKey(session, request.id));
    if (entry) entry.request = request;
  }

  /**
   * Removes and returns the session's pending request a response id answers,
   * or `'expired'` for a request that ended unanswered: its late answer must
   * not reach the client unrewritten. `own` is the request a POST stream
   * carried (its current record, as `attach` left it): an answer with its id
   * is that request's alone, never another request's under the same id.
   */
  take(
    session: string,
    id: string | number,
    own?: ToolListRequest,
  ): ToolListRequest | 'expired' | { readonly replay: unknown } | undefined {
    // A closed route's answers all arrive after it ended.
    if (this.closed) return 'expired';
    // A request past its deadline expires now, once, even if the sweep timer
    // has not fired yet, so its answer is refused as any late answer is.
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
    // A reused id's request is answered on its own POST only; any other
    // copy under the id is refused, and the request stays pending.
    if (entry?.postOnly) return 'expired';
    this.entries.delete(key);
    if (entry) return entry.request;
    // A replayed copy of an answer (an SSE resumption) gets the page the
    // first copy became; the record stays until it ages out.
    if (answered)
      return answered.page ? { replay: answered.page.result } : 'expired';
    // A replayed copy of a late answer is refused as the first was.
    return this.retired.has(key) ? 'expired' : undefined;
  }

  /** Records the page an answered request became, for replayed copies. */
  remember(session: string, request: ToolListRequest, result: unknown): void {
    let bytes = Infinity;
    try {
      bytes = Buffer.byteLength(JSON.stringify(result) ?? '');
    } catch {
      /* An unserializable page is not kept; its replay is refused. */
    }
    this.record(
      session,
      request,
      bytes <= MAX_REPLAY_PAGE_BYTES ? { result, bytes } : undefined,
    );
  }

  /**
   * Records an answered request whose page could not be prepared: every
   * replayed copy is refused, as the first copy was.
   */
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
    // Older pages give up their content first, their records staying so a
    // replay is refused; past that, the oldest records go. The page just
    // recorded is kept while it fits.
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

  /**
   * Releases everything the route held, its sweep timer included. Relays
   * still open on it refuse every list answer from then on.
   */
  close(): void {
    this.closed = true;
    clearTimeout(this.sweep);
    this.sweep = undefined;
    this.entries.clear();
    this.retired.clear();
    this.answered.clear();
    this.replayBytes = 0;
  }

  /** True while `request` is the session's pending request for its id. */
  holds(session: string, request: ToolListRequest): boolean {
    return (
      this.entries.get(requestKey(session, request.id))?.request === request
    );
  }

  /**
   * Forgets `request` once its POST stream settled it, and nothing newer. An
   * expired request's record stays until it ages out: its answer may still
   * be replayed on the session's GET stream.
   */
  drop(session: string, request: ToolListRequest): void {
    const key = requestKey(session, request.id);
    if (this.entries.get(key)?.request === request) this.entries.delete(key);
  }

  /**
   * Retires `request` when its POST stream ended before its answer was
   * claimed: a later copy of that answer, on the session's GET stream or a
   * replay, is refused as an expired request's is. Its failure is reported
   * by the caller, not here. Nothing newer under the id is touched.
   */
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
    // Past the bound the oldest record is forgotten first.
    if (this.retired.size > MAX_RETIRED_TOOL_LISTS) {
      const oldest = this.retired.keys().next().value;
      if (oldest !== undefined) this.retired.delete(oldest);
    }
  }

  /**
   * Ends a closed session's requests without reporting them expired: each
   * one still pending is retired, and the session's retired and answered
   * records stay until they age out, so an answer still queued on its GET
   * stream is refused or replayed rather than relayed unrewritten.
   */
  endSession(session: string): void {
    for (const [key, entry] of this.entries)
      if (entry.session === session) {
        this.entries.delete(key);
        this.keepRetired(key, entry.session, entry.request);
      }
    this.schedule();
  }

  /**
   * False when no response on this route can need rewriting or refusing: no
   * request is pending and none expired recently enough to be answered late.
   */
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

/**
 * Reads the buffered POST body of a gated route. `refuse` answers a batch or
 * an unanswerable list, which the route could not rewrite.
 */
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

/** One MCP session's view of a route's pending lists. */
export interface SessionToolLists {
  readonly lists: PendingToolLists;
  readonly session: string;
  /** The list request a POST stream carried; a GET stream has none. */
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
    // Only a list replays as the page its first copy became; any other
    // answer under the id passes.
    return isRecord(message.result) && Array.isArray(message.result.tools)
      ? { ...message, result: request.replay }
      : message;
  if (request === 'expired')
    // Its request already ended unanswered; a list arriving now has no page
    // to become, so it is refused rather than relayed unrewritten. Any other
    // answer under a reused id passes.
    return isRecord(message.result) && Array.isArray(message.result.tools)
      ? unusableAnswer(message.id)
      : message;
  // An error answer still settles the request; only a result is rewritten.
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
    // The request was claimed: a replayed copy is refused like this one.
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

/** One bounded refusal standing for a whole upstream batch. */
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

/**
 * Rewrites a message or a JSON-RPC batch. A batch that repeats a response id
 * is refused whole, with one bounded error, before anything in it is taken
 * or rewritten; a rewritten batch past the size bound has its rewritten
 * answers refused, and one still past it is refused whole. No upstream batch
 * can multiply a page or grow past the bound.
 */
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

/** Rewrites one SSE event when its data is the list's response. */
async function rewriteEvent(
  lines: readonly string[],
  pending: SessionToolLists,
  rewrite: Rewrite,
): Promise<string> {
  const original = `${lines.join('\n')}\n\n`;
  // An idle stream (nothing pending) is relayed without parsing.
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

/**
 * Relays an upstream answer on a gated route with a session list transform,
 * rewriting the response to any pending `tools/list` request in a JSON body or
 * an SSE stream. `own` is the list request this POST carried, if any; a GET
 * stream has none. Only complete events are written, so an aborted or
 * oversized stream never relays part of a list.
 */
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
  // The proxy never asks for compression; an encoded list cannot be rewritten.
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
  // A POST's own answer is buffered whatever its JSON content type; a GET that
  // is not an event stream carries no responses.
  if (status < 200 || status >= 300 || (!stream && !own)) {
    if (own && (status < 200 || status >= 300))
      await notifyToolListFailure(rewrite, own);
    res.writeHead(status, upstream.statusMessage, headers);
    upstream.pipe(res);
    return;
  }
  // The rewritten body has its own length and framing. `content-length` is
  // never on the safe response-header list, so it cannot go stale here.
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
    // A broken stream answered nothing: retire the traversal that asked.
    if (own) await notifyToolListFailure(rewrite, own);
    throw error;
  }
  // A list the client abandoned, or one that failed, retires its request; a
  // request already answered ignores the second report. A final answer
  // (not a 202, which leaves it to the GET stream) that did not answer the
  // POST's own request, such as an unparseable body, retires it too.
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

/** Answers the request's own list with an error when nothing was relayed yet. */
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
    return text; // Not JSON-RPC: relay as received.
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
    // An aborted upstream response rejects the iteration.
    return 'closed-early';
  }
  // A truncated body is never parsed or advertised.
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

/** Resolves once the response accepts more data. */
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

/**
 * Splits SSE text into lines (`\r\n`, `\r` or `\n`) and lines into events; a
 * blank line ends an event. A chunk ending in `\r` has ended its line; a `\n`
 * that starts the next chunk belongs to the same terminator.
 */
class EventAssembler {
  /** The current line's text so far, kept in chunks and joined once. */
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

  /** Feeds decoded text; false once the event being assembled is too large. */
  async push(text: string, final = false): Promise<boolean> {
    let next = text;
    if (next && this.skipLineFeed) {
      this.skipLineFeed = false;
      if (next.startsWith('\n')) next = next.slice(1);
    }
    if (next.endsWith('\r')) this.skipLineFeed = true;
    // Only the new text is scanned; a long line costs linear work overall.
    const parts = next.split(/\r\n|\r|\n/);
    const last = parts.pop() ?? '';
    for (const [index, part] of parts.entries())
      await this.line(index === 0 ? this.takePartial() + part : part);
    if (last) {
      this.partial.push(last);
      this.partialBytes += Buffer.byteLength(last);
    }
    // At end of stream an unterminated line or event is discarded (SSE).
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
  // A client that leaves releases the upstream stream at once, even when idle.
  res.once('close', () => {
    if (!upstream.complete) upstream.destroy();
  });
  // Multi-byte characters may span chunks.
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
  // An early close rejects the read; the check guards a body that ends short.
  if (!upstream.complete)
    throw new Error('The MCP server closed the response early.');
  await events.push(decoder.end(), true);
  res.end();
  return 'done';
}
