import { createHash } from 'node:crypto';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { SUBSCHEMA_MAP_KEYWORDS } from '@canopy/desktop-shared/json-schema-positions';
import type { McpSchemaInputClassifier } from '@canopy/desktop-shared/node/opencode/schema-validation';
import { ToolSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  SOURCE_INPUT_SCHEMA_META,
  canonicalJson as canonicalSnapshotJson,
  sourceInputSchemaMeta,
} from '@canopy/desktop-shared/node/capabilities/effective-snapshot';
import { antigravityAdvertisedSchema } from '@canopy/desktop-shared/node/antigravity/mcp-schema';
import type { McpToolCallTranslation } from '@canopy/execution-engine/node/codex-runtime/mcp-tool-call-transform';
import {
  deferredMcpTools,
  parseDeferredMcpCall,
  searchDeferredMcpTools,
} from './deferred-tool-catalog';

const MAX_TOOLS_PER_SERVER = 5000;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_TRAVERSAL_BYTES = 2 * MAX_CATALOG_BYTES;

interface AntigravityExternalToolSchema {
  readonly server: string;
  readonly tool: string;
  readonly inputSchema: JsonValue;
}

export type AntigravityExternalToolCallCheck =
  | { readonly ok: true; readonly entry: AntigravityExternalToolSchema }
  | { readonly ok: false; readonly refusal: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const MAX_SCHEMA_DEPTH = 128;

function jsonValue(value: unknown, depth = 0): JsonValue | undefined {
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  if (Array.isArray(value)) {
    const items: JsonValue[] = [];
    for (const item of value) {
      const copy = jsonValue(item, depth + 1);
      if (copy === undefined) return undefined;
      items.push(copy);
    }
    return items;
  }
  if (!isRecord(value)) return undefined;
  const copy: { [key: string]: JsonValue } = {};
  for (const [key, item] of Object.entries(value)) {
    const child = jsonValue(item, depth + 1);
    if (child === undefined) return undefined;
    Object.defineProperty(copy, key, {
      value: child,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

const VALUE_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);

const REFERENCE_KEYWORDS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

function resolvePointer(
  root: JsonValue,
  reference: string,
): JsonValue | undefined {
  if (reference === '#') return root;
  if (!reference.startsWith('#/')) return undefined;
  let target: JsonValue | undefined = root;
  for (const raw of reference.slice(2).split('/')) {
    let token: string;
    try {
      token = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      return undefined;
    }
    if (target === null || typeof target !== 'object') return undefined;
    target = Array.isArray(target)
      ? target[Number(token)]
      : Object.prototype.hasOwnProperty.call(target, token)
        ? target[token]
        : undefined;
  }
  return target;
}

function hasUnfollowedReference(value: JsonValue, root = true): boolean {
  if (Array.isArray(value))
    return value.some((child) => hasUnfollowedReference(child, false));
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => {
    if (child === undefined) return false;
    if (key === '$id' && !root) return true;
    if (REFERENCE_KEYWORDS.has(key) && typeof child === 'string')
      return child !== '#' && !child.startsWith('#/');
    return hasUnfollowedReference(child, false);
  });
}

function hasProtoKey(root: JsonValue): boolean {
  const walkLiterals = hasUnfollowedReference(root);
  const seen = new Set<JsonValue>();
  const pending: JsonValue[] = [root];
  const walk = (value: JsonValue, names: boolean): boolean => {
    if (Array.isArray(value)) return value.some((child) => walk(child, false));
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => {
      if (key === '__proto__') return true;
      if (child === undefined) return false;
      if (!names && REFERENCE_KEYWORDS.has(key) && typeof child === 'string') {
        const target = resolvePointer(root, child);
        if (target !== undefined) pending.push(target);
        return false;
      }
      if (!names && !walkLiterals && VALUE_KEYWORDS.has(key)) return false;
      return walk(child, !names && SUBSCHEMA_MAP_KEYWORDS.has(key));
    });
  };
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    if (walk(next, false)) return true;
  }
  return false;
}

interface Recorded {
  readonly entry: AntigravityExternalToolSchema;
  readonly declaration?: Tool;
  readonly description?: string;
  readonly uncheckable: boolean;
  readonly serializedSchema: string;
}

type Slot = Recorded | 'ambiguous';

interface Observation {
  readonly slot: Slot;
  readonly seq: number;
}

interface Traversal {
  readonly start: number;
  readonly reader?: string;
  readonly tools: Map<string, Observation>;
  readonly cursors: Set<string>;
  chain: string;
  expects?: string;
  bytes: number;
  valid: boolean;
  touched: number;
}

interface CompletedListing {
  readonly start: number;
  readonly end: number;
  readonly tools: Map<string, Observation>;
  readonly digest: string;
  readonly valid: boolean;
}

interface Listings {
  seq: number;
  pending: Traversal[];
  latest?: CompletedListing;
  completed: { start: number; digest: string; valid: boolean }[];
  droppedStart: number;
  disputes: Map<string, number>;
  disputedAll?: number;
  search?: { seq: number; revision: string };
  issuedBy: Map<number, number>;
  readerStarts: Map<string, number>;
  consumed: Set<number>;
  grant?: number;
}

const MAX_PENDING_TRAVERSALS = 4;
const TRAVERSAL_IDLE_MS = 90_000;
const MAX_PENDING_BYTES = MAX_TRAVERSAL_BYTES;
const MAX_COMPLETED_RECORDS = 16;
const MAX_PAGES = 100;
const MAX_BOUND_REQUESTS = 256;
const MAX_TRACKED_READERS = 64;
const MAX_CONSUMED_TICKETS = 1024;

function recordTool(
  tools: Map<string, Observation>,
  prior: (name: string, serializedSchema: string) => Recorded | undefined,
  server: string,
  raw: unknown,
  seq: number,
): boolean {
  if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name) return false;
  const name = raw.name;
  const inputSchema = jsonValue(raw.inputSchema);
  if (!isRecord(inputSchema)) return false;
  const advertisedSchema = antigravityAdvertisedSchema(inputSchema);
  const serializedSchema = canonicalJson(inputSchema);
  const parsed = ToolSchema.safeParse({
    ...raw,
    inputSchema: advertisedSchema,
    _meta: {
      ...(isRecord(raw._meta) ? raw._meta : {}),
      [SOURCE_INPUT_SCHEMA_META]: sourceInputSchemaMeta(
        createHash('sha256').update(serializedSchema).digest('hex'),
        isRecord(raw._meta),
        isRecord(raw._meta) && SOURCE_INPUT_SCHEMA_META in raw._meta
          ? raw._meta[SOURCE_INPUT_SCHEMA_META]
          : undefined,
      ),
    },
  });
  const existing = tools.get(name)?.slot;
  if (
    existing === 'ambiguous' ||
    (existing && existing.serializedSchema !== serializedSchema)
  ) {
    tools.set(name, { slot: 'ambiguous', seq });
    return false;
  }
  const same = prior(name, serializedSchema);
  tools.set(name, {
    slot: {
      entry: same?.entry ?? { server, tool: name, inputSchema },
      declaration: parsed.data,
      description:
        typeof raw.description === 'string' ? raw.description : undefined,
      uncheckable: same?.uncheckable ?? hasProtoKey(inputSchema),
      serializedSchema,
    },
    seq,
  });
  return existing === undefined && parsed.success;
}

export function mcpToolDeclarationKey(
  description: unknown,
  inputSchema: unknown,
): string {
  let schema: string;
  try {
    schema = canonicalJson(inputSchema);
  } catch {
    return '';
  }
  return (
    JSON.stringify([typeof description === 'string' ? description : null]) +
    schema
  );
}

function canonicalJson(value: unknown): string {
  return canonicalSnapshotJson(value, MAX_SCHEMA_DEPTH);
}

const RETIRED = 0;

function forgetTickets(listings: Listings, traversal: Traversal): void {
  for (const [ticket, start] of listings.issuedBy)
    if (start === traversal.start) listings.issuedBy.set(ticket, RETIRED);
}

function catalogDigest(tools: ReadonlyMap<string, Observation>): string {
  const hash = createHash('sha256');
  for (const name of [...tools.keys()].sort()) {
    const slot = tools.get(name)?.slot;
    hash.update(
      `${canonicalSnapshotJson(
        slot === undefined || slot === 'ambiguous'
          ? [name]
          : [name, slot.declaration ?? null, slot.serializedSchema],
        MAX_SCHEMA_DEPTH + 2,
      )}\n`,
    );
  }
  return hash.digest('hex');
}

function disagree(
  a: Observation | undefined,
  b: Observation | undefined,
): boolean {
  if (!a || !b) return true;
  if (a.slot === 'ambiguous' || b.slot === 'ambiguous')
    return a.slot !== b.slot;
  return a.slot.serializedSchema !== b.slot.serializedSchema;
}

export class AntigravityExternalToolSchemas {
  private readonly servers = new Map<string, Listings>();

  constructor(private readonly classify: McpSchemaInputClassifier) {}

  private listings(server: string): Listings {
    let listings = this.servers.get(server);
    if (!listings) {
      listings = {
        seq: 0,
        pending: [],
        completed: [],
        droppedStart: 0,
        disputes: new Map(),
        issuedBy: new Map(),
        readerStarts: new Map(),
        consumed: new Set(),
      };
      this.servers.set(server, listings);
    }
    return listings;
  }

  advertise(
    server: string,
    page: {
      cursor?: string;
      result: unknown;
      reader?: string;
      failed?: boolean;
      closed?: boolean;
      requested?: boolean;
      ticket?: unknown;
      grant?: number;
    },
  ): unknown {
    const { result, cursor, reader } = page;
    this.expireIdle(server);
    const listings = this.listings(server);
    if (page.grant !== undefined && page.grant !== listings.grant) {
      if (listings.grant !== undefined && page.grant < listings.grant) {
        if (page.requested || page.failed) return undefined;
        throw new Error('The MCP tool list changed during discovery.');
      }
      if (listings.grant !== undefined) this.reset(server);
      this.listings(server).grant = page.grant;
      return this.advertise(server, page);
    }
    const own = (pending: Traversal): boolean => pending.reader === reader;
    if (page.requested) {
      const issued = ++listings.seq;
      const issuer = listings.pending.filter(
        (pending) => own(pending) && pending.expects === cursor,
      );
      if (cursor !== undefined)
        for (const pending of issuer) pending.touched = Date.now();
      if (cursor !== undefined && issuer.length === 1 && issuer[0]) {
        listings.issuedBy.set(issued, issuer[0].start);
        while (listings.issuedBy.size > MAX_BOUND_REQUESTS) {
          const oldest = listings.issuedBy.keys().next();
          if (oldest.done) break;
          listings.issuedBy.delete(oldest.value);
        }
      }
      return issued;
    }
    const ticket =
      typeof page.ticket === 'number' &&
      Number.isSafeInteger(page.ticket) &&
      page.ticket > 0 &&
      page.ticket <= listings.seq
        ? page.ticket
        : undefined;
    if (ticket !== undefined) {
      if (listings.consumed.has(ticket)) {
        if (page.failed) return undefined;
        throw new Error('The MCP tool list changed during discovery.');
      }
      listings.consumed.add(ticket);
      if (listings.consumed.size > MAX_CONSUMED_TICKETS) {
        const oldest = listings.consumed.values().next();
        if (!oldest.done) listings.consumed.delete(oldest.value);
      }
    }
    const boundStart =
      ticket !== undefined && cursor !== undefined
        ? listings.issuedBy.get(ticket)
        : undefined;
    if (ticket !== undefined) listings.issuedBy.delete(ticket);
    const bound = boundStart !== undefined;
    const issuer = bound
      ? listings.pending.find(
          (pending) =>
            own(pending) &&
            pending.start === boundStart &&
            pending.expects === cursor,
        )
      : undefined;
    if (page.failed) {
      if (bound) {
        if (issuer) this.discard(server, listings, issuer, true);
        return undefined;
      }
      const failed = listings.pending.filter(
        (item) =>
          own(item) &&
          (cursor === undefined
            ? page.closed === true && reader !== undefined
            : item.expects === cursor &&
              (ticket === undefined || item.start < ticket)),
      );
      if (reader !== undefined || failed.length === 1)
        for (const pending of failed)
          this.discard(server, listings, pending, cursor !== undefined);
      return undefined;
    }
    let continued: Traversal | undefined;
    if (
      cursor === undefined &&
      reader !== undefined &&
      ticket !== undefined &&
      (listings.readerStarts.get(reader) ?? 0) > ticket
    )
      throw new Error('The MCP tool list changed during discovery.');
    if (cursor === undefined && reader !== undefined) {
      const start = ticket ?? listings.seq + 1;
      for (const pending of listings.pending.filter(
        (item) => own(item) && item.start < start,
      ))
        this.discard(server, listings, pending);
    }
    if (bound) {
      if (!issuer)
        throw new Error('The MCP tool list changed during discovery.');
      continued = issuer;
    } else if (cursor !== undefined) {
      const awaitingBound = new Set(listings.issuedBy.values());
      const waiting = listings.pending.filter(
        (pending) =>
          own(pending) &&
          pending.expects === cursor &&
          !awaitingBound.has(pending.start) &&
          (ticket === undefined || pending.start < ticket),
      );
      continued = waiting[0];
      if (!continued)
        throw new Error('The MCP tool list changed during discovery.');
      if (waiting.some((pending) => pending.chain !== continued?.chain)) {
        for (const pending of waiting) this.discard(server, listings, pending);
        throw new Error('The MCP tool list changed during discovery.');
      }
    }
    try {
      return this.record(server, listings, continued, result, reader, ticket);
    } catch (error) {
      if (continued) this.discard(server, listings, continued, true);
      throw error;
    }
  }

  private record(
    server: string,
    listings: Listings,
    continued: Traversal | undefined,
    result: unknown,
    reader: string | undefined,
    ticket: number | undefined,
  ): unknown {
    if (!isRecord(result) || !Array.isArray(result.tools))
      throw new Error('The MCP tool list is invalid.');
    const next = result.nextCursor;
    let chainText: string;
    try {
      chainText = canonicalSnapshotJson(result.tools, MAX_SCHEMA_DEPTH + 2);
    } catch {
      chainText = JSON.stringify(result.tools);
    }
    const pageBytes = Buffer.byteLength(JSON.stringify([result.tools, next]));
    if (
      result.tools.length > MAX_TOOLS_PER_SERVER ||
      pageBytes > MAX_CATALOG_BYTES ||
      (continued && continued.bytes + pageBytes > MAX_TRAVERSAL_BYTES)
    )
      throw new Error('The MCP tool list exceeds its limit.');
    if (
      next !== undefined &&
      (typeof next !== 'string' ||
        !next ||
        continued?.cursors.has(next) ||
        (continued?.cursors.size ?? 0) >= MAX_PAGES)
    )
      throw new Error('The MCP tool list pagination is invalid.');
    const seq = ++listings.seq;
    const traversal: Traversal = continued ?? {
      start: ticket ?? seq,
      reader,
      tools: new Map(),
      cursors: new Set(),
      chain: '',
      bytes: 0,
      valid: true,
      touched: Date.now(),
    };
    if (!continued && reader !== undefined) {
      const starts = listings.readerStarts;
      starts.delete(reader);
      starts.set(reader, Math.max(traversal.start, starts.get(reader) ?? 0));
      while (starts.size > MAX_TRACKED_READERS) {
        const oldest = starts.keys().next();
        if (oldest.done) break;
        starts.delete(oldest.value);
      }
    }
    traversal.touched = Date.now();
    traversal.bytes += pageBytes;
    traversal.chain = createHash('sha256')
      .update(`${traversal.chain}:${chainText}`)
      .digest('hex');
    for (const tool of result.tools) {
      if (
        !recordTool(
          traversal.tools,
          (name, serializedSchema) =>
            this.reported(server, name, serializedSchema),
          server,
          tool,
          seq,
        )
      )
        traversal.valid = false;
    }
    if (traversal.tools.size > MAX_TOOLS_PER_SERVER)
      throw new Error('The MCP tool list exceeds its limit.');
    if (typeof next === 'string') {
      traversal.cursors.add(next);
      traversal.expects = next;
      if (!continued) listings.pending.push(traversal);
      this.bound(server, listings);
    } else {
      listings.pending = listings.pending.filter(
        (pending) => pending !== traversal,
      );
      forgetTickets(listings, traversal);
      const digest = catalogDigest(traversal.tools);
      const latest = listings.latest;
      if (latest && traversal.start <= latest.end)
        for (const name of new Set([
          ...latest.tools.keys(),
          ...traversal.tools.keys(),
        ]))
          if (disagree(latest.tools.get(name), traversal.tools.get(name)))
            this.dispute(listings, name, seq);
      if (!latest || traversal.start > latest.start) {
        listings.latest = {
          start: traversal.start,
          end: seq,
          tools: traversal.tools,
          digest,
          valid: traversal.valid,
        };
        for (const [name, at] of listings.disputes)
          if (at < traversal.start) listings.disputes.delete(name);
        if (
          listings.disputedAll !== undefined &&
          listings.disputedAll < traversal.start
        )
          listings.disputedAll = undefined;
      }
      listings.completed.push({
        start: traversal.start,
        digest,
        valid: traversal.valid,
      });
      while (listings.completed.length > MAX_COMPLETED_RECORDS) {
        const dropped = listings.completed.shift();
        if (dropped)
          listings.droppedStart = Math.max(
            listings.droppedStart,
            dropped.start,
          );
      }
    }
    return { ...result, tools: continued ? [] : deferredMcpTools };
  }

  private discard(
    server: string,
    listings: Listings,
    traversal: Traversal,
    failed = false,
  ): void {
    if (!listings.pending.includes(traversal)) return;
    const latest = listings.latest;
    if (failed && latest && latest.start < traversal.start)
      for (const name of latest.tools.keys())
        if (!traversal.tools.has(name))
          this.dispute(listings, name, traversal.start);
    for (const [name, observation] of traversal.tools)
      if (
        this.lookup(server, name)?.slot === 'ambiguous' &&
        !(listings.latest && listings.latest.start > observation.seq)
      )
        this.dispute(listings, name, observation.seq);
    listings.pending = listings.pending.filter(
      (pending) => pending !== traversal,
    );
    forgetTickets(listings, traversal);
    listings.search = undefined;
  }

  private expireIdle(server: string): void {
    const listings = this.servers.get(server);
    if (!listings) return;
    const now = Date.now();
    for (const pending of listings.pending.filter(
      (item) => now - item.touched > TRAVERSAL_IDLE_MS,
    ))
      this.discard(server, listings, pending);
  }

  private dispute(listings: Listings, name: string, seq: number): void {
    listings.search = undefined;
    if (listings.disputedAll !== undefined) {
      listings.disputedAll = Math.max(listings.disputedAll, seq);
      return;
    }
    const at = Math.max(seq, listings.disputes.get(name) ?? seq);
    listings.disputes.set(name, at);
    if (listings.disputes.size > MAX_TOOLS_PER_SERVER) {
      const latest = Math.max(...listings.disputes.values());
      listings.disputes.clear();
      listings.disputedAll = latest;
    }
  }

  private bound(server: string, listings: Listings): void {
    listings.pending.sort((a, b) => a.start - b.start);
    let bytes = listings.pending.reduce((sum, item) => sum + item.bytes, 0);
    while (
      listings.pending.length > MAX_PENDING_TRAVERSALS ||
      (bytes > MAX_PENDING_BYTES && listings.pending.length > 1)
    ) {
      const evicted = listings.pending[0];
      if (!evicted) break;
      this.discard(server, listings, evicted);
      bytes -= evicted.bytes;
    }
  }

  private lookup(server: string, name: string): Observation | undefined {
    const listings = this.servers.get(server);
    if (!listings) return undefined;
    const latest = listings.latest;
    const omitted =
      latest !== undefined &&
      !latest.tools.has(name) &&
      listings.pending.some(
        (pending) => pending.start <= latest.end && pending.tools.has(name),
      );
    const reports = [
      listings.latest?.tools.get(name),
      ...listings.pending.map((pending) => pending.tools.get(name)),
    ].filter((report): report is Observation => report !== undefined);
    let found: Observation | undefined;
    for (const report of reports)
      if (!found || report.seq > found.seq) found = report;
    if (!found) return undefined;
    const disputed =
      omitted ||
      listings.disputedAll !== undefined ||
      listings.disputes.has(name);
    if (disputed) return { slot: 'ambiguous', seq: found.seq };
    const schema =
      found.slot === 'ambiguous' ? undefined : found.slot.serializedSchema;
    return reports.every(
      ({ slot }) => slot !== 'ambiguous' && slot.serializedSchema === schema,
    )
      ? found
      : { slot: 'ambiguous', seq: found.seq };
  }

  private reported(
    server: string,
    name: string,
    serializedSchema: string,
  ): Recorded | undefined {
    const listings = this.servers.get(server);
    for (const tools of [
      listings?.latest?.tools,
      ...(listings?.pending ?? []).map((pending) => pending.tools),
    ]) {
      const slot = tools?.get(name)?.slot;
      if (
        slot &&
        slot !== 'ambiguous' &&
        slot.serializedSchema === serializedSchema
      )
        return slot;
    }
    return undefined;
  }

  private current(server: string): Map<string, Slot> {
    const listings = this.servers.get(server);
    const names = new Set<string>();
    for (const name of listings?.latest?.tools.keys() ?? []) names.add(name);
    for (const traversal of listings?.pending ?? [])
      for (const name of traversal.tools.keys()) names.add(name);
    const current = new Map<string, Slot>();
    for (const name of names) {
      const seen = this.lookup(server, name);
      if (seen) current.set(name, seen.slot);
    }
    return current;
  }

  listingMark(server: string): number {
    return this.servers.get(server)?.seq ?? 0;
  }

  listedTools(server: string, since: number): Tool[] | undefined {
    this.expireIdle(server);
    const listings = this.servers.get(server);
    const latest = listings?.latest;
    if (!listings || !latest?.valid || listings.droppedStart > since)
      return undefined;
    const window = listings.completed.filter((item) => item.start > since);
    if (
      window.length === 0 ||
      window.some((item) => !item.valid || item.digest !== latest.digest)
    )
      return undefined;
    for (const [name, { slot }] of latest.tools)
      if (
        slot !== 'ambiguous' &&
        this.lookup(server, name)?.slot === 'ambiguous'
      )
        return undefined;
    return [...latest.tools.values()].flatMap(({ slot }) =>
      slot === 'ambiguous' || !slot.declaration ? [] : [slot.declaration],
    );
  }

  private searchRevision(server: string, tools: Map<string, Slot>): string {
    const listings = this.listings(server);
    if (listings.search?.seq === listings.seq) return listings.search.revision;
    const hash = createHash('sha256');
    for (const [name, slot] of tools) {
      hash.update(
        slot === 'ambiguous'
          ? JSON.stringify([name])
          : JSON.stringify([
              name,
              slot.description ?? null,
              slot.entry.inputSchema,
            ]),
      );
    }
    const revision = hash.digest('hex');
    listings.search = { seq: listings.seq, revision };
    return revision;
  }

  private reset(server: string): void {
    const previous = this.servers.get(server);
    if (!previous) return;
    this.servers.delete(server);
    const fresh = this.listings(server);
    fresh.seq = previous.seq;
    fresh.consumed = previous.consumed;
    for (const ticket of previous.issuedBy.keys())
      fresh.issuedBy.set(ticket, RETIRED);
  }

  translate(
    server: string,
    name: string,
    args: unknown,
    visible?: ReadonlyMap<string, string>,
    grant?: number,
  ): McpToolCallTranslation {
    this.expireIdle(server);
    if (name === 'tool_search') {
      if (!this.servers.has(server))
        return localRefusal('This MCP server has not listed its tools yet.');
      if (grant !== undefined && this.servers.get(server)?.grant !== grant)
        return localRefusal(
          "This MCP server's authorization changed during this turn, so its earlier tool list is not shown.",
        );
      const current = this.current(server);
      const tools = [...current.values()].flatMap((slot) =>
        slot === 'ambiguous' ||
        (visible &&
          visible.get(slot.entry.tool) !==
            mcpToolDeclarationKey(slot.description, slot.entry.inputSchema))
          ? []
          : [
              {
                name: slot.entry.tool,
                description: slot.description,
                inputSchema: slot.entry.inputSchema,
              },
            ],
      );
      const revision = this.searchRevision(server, current);
      return {
        result: searchDeferredMcpTools(
          tools,
          args,
          visible
            ? createHash('sha256')
                .update(revision)
                .update(JSON.stringify([...visible].sort()))
                .digest('hex')
            : revision,
        ),
        current: (): boolean =>
          this.servers.has(server) &&
          (grant === undefined || this.servers.get(server)?.grant === grant) &&
          this.searchRevision(server, this.current(server)) === revision,
      };
    }
    if (name === 'tool_call') {
      if (
        grant !== undefined &&
        this.servers.has(server) &&
        this.servers.get(server)?.grant !== grant
      )
        return localRefusal(
          "This MCP server's authorization changed during this turn. List its tools again before calling one.",
        );
      const call = parseDeferredMcpCall(args);
      if (call) return { forward: call };
      return localRefusal(
        'Pass a tool name and an arguments object to tool_call.',
      );
    }
    return localRefusal('Use tool_search and tool_call on this MCP server.');
  }

  async check(
    server: string,
    tool: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<AntigravityExternalToolCallCheck> {
    this.expireIdle(server);
    const slot = this.lookup(server, tool)?.slot;
    if (slot === undefined)
      return refuse('This MCP server did not list that tool in this session.');
    if (slot === 'ambiguous')
      return refuse('This MCP server listed that tool more than once.');
    const { entry } = slot;
    if (slot.uncheckable) return refuse(UNCHECKABLE);
    const outcome = await this.classify(entry.inputSchema, args, signal);
    if (!this.isCurrent(entry))
      return refuse('The tool list changed while the call was checked.');
    if (outcome === 'valid') return { ok: true, entry };
    if (outcome === 'invalid')
      return refuse("The arguments do not match the tool's input schema.");
    return refuse(
      outcome === 'unsupported'
        ? UNCHECKABLE
        : "The arguments couldn't be checked against the tool's input schema.",
    );
  }

  confirm(
    checked: AntigravityExternalToolSchema,
    args: unknown,
    signal: AbortSignal,
  ): Promise<AntigravityExternalToolCallCheck> {
    return this.isCurrent(checked)
      ? Promise.resolve({ ok: true, entry: checked })
      : this.check(checked.server, checked.tool, args, signal);
  }

  isCurrent(checked: AntigravityExternalToolSchema): boolean {
    this.expireIdle(checked.server);
    const slot = this.lookup(checked.server, checked.tool)?.slot;
    return slot !== undefined && slot !== 'ambiguous' && slot.entry === checked;
  }
}

function localRefusal(text: string): McpToolCallTranslation {
  return { result: { isError: true, content: [{ type: 'text', text }] } };
}

const UNCHECKABLE =
  "This tool's input schema can't be checked here, so the call was not sent.";

function refuse(refusal: string): AntigravityExternalToolCallCheck {
  return { ok: false, refusal };
}
