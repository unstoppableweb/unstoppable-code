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
import { antigravityAdvertisedSchema } from './mcp-schema';
import type { McpToolCallTranslation } from '@canopy/execution-engine/node/codex-runtime/mcp-tool-call-transform';
import {
  deferredMcpTools,
  parseDeferredMcpCall,
  searchDeferredMcpTools,
} from './deferred-tool-catalog';

const MAX_TOOLS_PER_SERVER = 5000;
/** One page as received, at most: the relays' own response bound. */
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
/**
 * The raw pages one traversal may hold in memory, all told. Larger than a
 * page and than the snapshot bound, which applies to the projected catalog
 * at capture: a catalog whose raw pages are larger than what is recorded
 * (schemas the projection simplifies) still lists, as before this bound.
 */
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

/** How deeply nested a relayed schema may be. */
const MAX_SCHEMA_DEPTH = 128;

/** Copies parsed JSON; anything else is not a schema this host can relay. */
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
    // A parsed "__proto__" key is data, never the prototype setter.
    Object.defineProperty(copy, key, {
      value: child,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** Keywords whose values are instance data, never schemas Ajv evaluates. */
const VALUE_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);

const REFERENCE_KEYWORDS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

/** Resolves a local JSON Pointer reference (`#/a/b`) within `root`. */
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

/**
 * Whether a reference may resolve somewhere `resolvePointer` cannot follow:
 * anything but a root pointer (`#` or `#/…`), or any nested `$id`, which
 * re-bases `#/…` references inside it (Ajv resolves them against it).
 */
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

/**
 * True when the key "__proto__" appears anywhere Ajv may evaluate as a schema
 * (for example as a property name); Ajv skips constraints there. Unknown
 * keywords are walked too, and local `$ref` targets are followed even into
 * literal values, because Ajv evaluates whatever a reference points at.
 * Literal values are otherwise not walked, and keys of a shared subschema map
 * are names, never keywords. Each referenced target is walked once.
 */
function hasProtoKey(root: JsonValue): boolean {
  // A reference that cannot be followed here can reach any value, so literal
  // values are walked as well when one is present.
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

/** A slot and the listing sequence of the page that reported it. */
interface Observation {
  readonly slot: Slot;
  readonly seq: number;
}

/**
 * One reader's walk of the upstream cursor chain. The runtime and the
 * snapshot reader list the same route concurrently. Each first page starts
 * its own traversal, and a continuation advances a traversal of the same
 * reader (its stdio connection or MCP session) that expects its cursor. A
 * transport without a reader identity cannot tell readers apart, so its
 * traversals that expect the same cursor must have read identical pages:
 * whichever one a page joins, every traversal is a chain of pages one reader
 * could have read in that order.
 */
interface Traversal {
  readonly start: number;
  readonly reader?: string;
  readonly tools: Map<string, Observation>;
  /** Cursors this chain has issued, to refuse cycles and long chains. */
  readonly cursors: Set<string>;
  /** Digest of the chain's tool pages so far, to compare traversals. */
  chain: string;
  expects?: string;
  bytes: number;
  valid: boolean;
  /** When the traversal last got a page or a request for its next one. */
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
  /** Increments with every page; orders observations and listing windows. */
  seq: number;
  pending: Traversal[];
  /** The completed listing that started last; an older one never replaces it. */
  latest?: CompletedListing;
  /** Start and digest of recent completions, for a reader's own window. */
  completed: { start: number; digest: string; valid: boolean }[];
  /** Highest start among completions no longer in `completed`. */
  droppedStart: number;
  /**
   * Tools whose reports conflicted where their order is unknown: listings
   * that overlapped, or an evicted traversal. Each stays ambiguous until a
   * listing that started after the conflict is published.
   */
  disputes: Map<string, number>;
  /** Set instead of `disputes` once too many tools conflict. */
  disputedAll?: number;
  search?: { seq: number; revision: string };
  /** The start of the traversal each continuation request was issued for. */
  issuedBy: Map<number, number>;
  /** The start of each named reader's newest traversal. */
  readerStarts: Map<string, number>;
  /** Tickets already answered, failed or expired. */
  consumed: Set<number>;
  /** The grant generation the listings were obtained under, when known. */
  grant?: number;
}

/** Readers per server: the runtime, the snapshot and a restart of either. */
const MAX_PENDING_TRAVERSALS = 4;
/**
 * How long a traversal may wait for its reader to ask for, or get, its next
 * page: the relays' request expiry with margin. A reader that stops paging
 * would otherwise keep its reports counted indefinitely.
 */
const TRAVERSAL_IDLE_MS = 90_000;
const MAX_PENDING_BYTES = MAX_TRAVERSAL_BYTES;
const MAX_COMPLETED_RECORDS = 16;
const MAX_PAGES = 100;
/** Unanswered requests remembered per server, as the relays bound them. */
const MAX_BOUND_REQUESTS = 256;
/** Named readers (connections or MCP sessions) remembered per server. */
const MAX_TRACKED_READERS = 64;
/** Answered tickets remembered per server, to refuse a second report. */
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
  // Snapshot evidence keeps the declaration earlier snapshots recorded: the
  // tool as the runtime was advertised it, with the projected input schema,
  // so a workflow saved before the wrappers keeps its digest. The snapshot
  // SDK rejects some valid JSON Schemas, including boolean property schemas;
  // the argument classifier still checks calls against the original.
  const advertisedSchema = antigravityAdvertisedSchema(inputSchema);
  // Schema identity ignores object key order, as declaration keys do.
  const serializedSchema = canonicalJson(inputSchema);
  // The declaration also names the source schema by digest, so a change the
  // projection drops still changes a workflow's binding.
  const parsed = ToolSchema.safeParse({
    ...raw,
    inputSchema: advertisedSchema,
    _meta: {
      ...(isRecord(raw._meta) ? raw._meta : {}),
      // A value the server itself sent under this key is kept inside the
      // record, so the snapshot as earlier recorded can be restored.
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
  // An unchanged schema keeps the entry a check or approval was bound to.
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

/**
 * Identifies a tool declaration by the description and input schema search
 * shows, so a listing elsewhere can confirm a cached declaration is current.
 * Object keys are compared in sorted order, so a schema whose keys arrive in
 * another order is the same declaration; array order still counts.
 */
export function mcpToolDeclarationKey(
  description: unknown,
  inputSchema: unknown,
): string {
  let schema: string;
  try {
    schema = canonicalJson(inputSchema);
  } catch {
    // Deeper than any schema this host records: it matches nothing.
    return '';
  }
  return (
    JSON.stringify([typeof description === 'string' ? description : null]) +
    schema
  );
}

/** Canonical JSON for schema identity, as deep as `jsonValue` admits. */
function canonicalJson(value: unknown): string {
  return canonicalSnapshotJson(value, MAX_SCHEMA_DEPTH);
}

/** Bound to a traversal that has left the pending list. */
const RETIRED = 0;

/**
 * Marks the tickets bound to a traversal that left the pending list. A late
 * answer to one of them stays bound, and refused, without keeping the
 * traversal alive.
 */
function forgetTickets(listings: Listings, traversal: Traversal): void {
  for (const [ticket, start] of listings.issuedBy)
    if (start === traversal.start) listings.issuedBy.set(ticket, RETIRED);
}

/**
 * A completed catalog's digest: every tool's declaration and original schema
 * in name order, so one catalog read in another order or paging compares
 * equal, and any difference in what it declares does not.
 */
function catalogDigest(tools: ReadonlyMap<string, Observation>): string {
  const hash = createHash('sha256');
  for (const name of [...tools.keys()].sort()) {
    const slot = tools.get(name)?.slot;
    // The declaration sits two levels inside this entry (the array, then
    // the declaration), so the depth any accepted schema may reach is
    // allowed for. The canonical text, and so the digest, is unchanged.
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

/** Whether two reports of a tool would check a call differently. */
function disagree(
  a: Observation | undefined,
  b: Observation | undefined,
): boolean {
  if (!a || !b) return true;
  if (a.slot === 'ambiguous' || b.slot === 'ambiguous')
    return a.slot !== b.slot;
  return a.slot.serializedSchema !== b.slot.serializedSchema;
}

/** One turn's selected upstream declarations, shared by its HTTP and stdio routes. */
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

  /**
   * Records one tools/list page and returns what the reader receives.
   * `reader` names the connection or MCP session that asked, when the
   * transport has one. `requested` reports a list request as it is sent and
   * returns its ticket; the page that answers it carries that `ticket`, so a
   * first page is ordered by when it was asked for, not when it arrived.
   * `failed` reports a list request that ended without a page, and `closed`
   * the reader's connection closing.
   */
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
      /** The generation of the grant the list request was sent under. */
      grant?: number;
    },
  ): unknown {
    const { result, cursor, reader } = page;
    this.expireIdle(server);
    const listings = this.listings(server);
    if (page.grant !== undefined && page.grant !== listings.grant) {
      // Generations only advance. A late answer sent under an earlier grant
      // is refused, never adopted.
      if (listings.grant !== undefined && page.grant < listings.grant) {
        if (page.requested || page.failed) return undefined;
        throw new Error('The MCP tool list changed during discovery.');
      }
      // A newer grant withdraws everything listed under the earlier one: its
      // metadata is not this grant's to show.
      if (listings.grant !== undefined) this.reset(server);
      this.listings(server).grant = page.grant;
      return this.advertise(server, page);
    }
    const own = (pending: Traversal): boolean => pending.reader === reader;
    if (page.requested) {
      const issued = ++listings.seq;
      // A continuation is bound to the one traversal that issued its cursor,
      // so its answer can advance no other.
      const issuer = listings.pending.filter(
        (pending) => own(pending) && pending.expects === cursor,
      );
      // Asking for the next page keeps a traversal alive.
      if (cursor !== undefined)
        for (const pending of issuer) pending.touched = Date.now();
      if (cursor !== undefined && issuer.length === 1 && issuer[0]) {
        // Only the traversal's start: a ticket never keeps a catalog alive.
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
    // Each request is answered, failed or expired once; a second report of
    // the same ticket changes nothing.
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
      // A failed first-page request started no traversal. A failed
      // continuation ends the traversal that asked, and a closed reader all
      // of its traversals.
      // An unbound failure can only end a traversal that existed when its
      // request was asked for, never one a restart created since.
      const failed = listings.pending.filter(
        (item) =>
          own(item) &&
          (cursor === undefined
            ? page.closed === true && reader !== undefined
            : item.expects === cursor &&
              (ticket === undefined || item.start < ticket)),
      );
      // Unnamed readers sharing a cursor cannot be told apart: retiring all
      // of them would end healthy listings, so none is retired.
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
      // This reader has started a newer listing since asking for this page.
      throw new Error('The MCP tool list changed during discovery.');
    if (cursor === undefined && reader !== undefined) {
      // A reader that starts over has abandoned the traversals it started
      // earlier; a late answer to an older request abandons none.
      const start = ticket ?? listings.seq + 1;
      for (const pending of listings.pending.filter(
        (item) => own(item) && item.start < start,
      ))
        this.discard(server, listings, pending);
    }
    if (bound) {
      // Its traversal was retired or moved on: this answer joins no other.
      if (!issuer)
        throw new Error('The MCP tool list changed during discovery.');
      continued = issuer;
    } else if (cursor !== undefined) {
      // An unbound request can only answer a traversal that already existed
      // when it was asked for, never one a restart created since, and never
      // one whose own continuation is bound to a request still unanswered:
      // that answer is the traversal's, and this one belongs to another.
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
      // Readers holding one cursor after different pages cannot be told
      // apart, so the page could join a chain its reader never read. None of
      // those chains can continue.
      if (waiting.some((pending) => pending.chain !== continued?.chain)) {
        for (const pending of waiting) this.discard(server, listings, pending);
        throw new Error('The MCP tool list changed during discovery.');
      }
    }
    try {
      return this.record(server, listings, continued, result, reader, ticket);
    } catch (error) {
      // A failed page ends its chain, so a retry can reuse the cursor.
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
    // Readers sharing a cursor are compared by what their pages declare, so
    // object key order is not a difference; array order still is.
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
      // Ordered by when its first page was asked for, where that is known.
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
      // The chain matches continuations; completed catalogs compare by what
      // they declare, whatever the order or paging that delivered it.
      const digest = catalogDigest(traversal.tools);
      const latest = listings.latest;
      // Listings that overlapped cannot be ordered: which reader's request
      // reached the server last is unknown. Where they disagree, neither wins.
      if (latest && traversal.start <= latest.end)
        for (const name of new Set([
          ...latest.tools.keys(),
          ...traversal.tools.keys(),
        ]))
          if (disagree(latest.tools.get(name), traversal.tools.get(name)))
            this.dispute(listings, name, seq);
      // A listing that started before the published one is older evidence,
      // even when it finishes later: it serves its own reader's window only.
      if (!latest || traversal.start > latest.start) {
        listings.latest = {
          start: traversal.start,
          end: seq,
          tools: traversal.tools,
          digest,
          valid: traversal.valid,
        };
        // A listing that started after a conflict settles it.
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

  /**
   * Ends a pending traversal. Its reports that conflict with the current
   * evidence outlive it as disputes, so dropping it never makes an older
   * schema current again.
   */
  private discard(
    server: string,
    listings: Listings,
    traversal: Traversal,
    /**
     * The traversal's continuation failed (an upstream or transport error,
     * an expiry or an invalid page), rather than its reader abandoning it.
     */
    failed = false,
  ): void {
    if (!listings.pending.includes(traversal)) return;
    // A refresh newer than the published catalog that failed before it
    // reached a published tool leaves that tool unconfirmed: the page that
    // failed may have changed it. It is refused until a listing that started
    // after the refresh completes. Abandoned traversals (a restart, an idle
    // or closed reader) and readers whose listings completed are unaffected.
    const latest = listings.latest;
    if (failed && latest && latest.start < traversal.start)
      for (const name of latest.tools.keys())
        if (!traversal.tools.has(name))
          this.dispute(listings, name, traversal.start);
    // Stamped with the conflicting report's own page, so any listing that
    // started after it, including this reader's restart, can settle it. One
    // already published that started after the report has settled it.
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
    // The searchable catalog changed without a new page.
    listings.search = undefined;
  }

  /** Retires traversals whose reader stopped paging, as `discard` does. */
  private expireIdle(server: string): void {
    const listings = this.servers.get(server);
    if (!listings) return;
    const now = Date.now();
    for (const pending of listings.pending.filter(
      (item) => now - item.touched > TRAVERSAL_IDLE_MS,
    ))
      this.discard(server, listings, pending);
  }

  /**
   * Records that a tool's reports conflict as of `seq`. Only a listing that
   * started after a conflict settles it, so a dispute's stamp only moves
   * later: an older report recorded afterwards never lowers it.
   */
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

  /**
   * Abandoned or excess traversals go first, oldest by their first page. An
   * evicted traversal's conflicting reports outlive it as disputes.
   */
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

  /**
   * What the current evidence says about a tool: the published listing and
   * every pending traversal. A pending traversal has not ended, so it
   * overlaps the published listing and cannot be ordered against it.
   * Reports that disagree on its schema, a published listing that omits a
   * tool an overlapping traversal reports, or an unsettled dispute make the
   * tool ambiguous, so no call is checked against either until a newer
   * listing completes. A traversal that started after the published listing
   * ended may add a tool: that is newer evidence, not a conflict.
   */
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

  /** Any retained report of this exact schema, to keep its entry's identity. */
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

  /** The tools calls and searches use, in a stable order. */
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

  /**
   * Marks the start of a reader's listing. Pass the mark to `listedTools`
   * once that reader has read every page.
   */
  listingMark(server: string): number {
    return this.servers.get(server)?.seq ?? 0;
  }

  /**
   * The complete catalog a reader's own traversal produced since `since`.
   * Traversals cannot be told apart by reader, so every listing completed in
   * that window must match; otherwise the reader's own catalog is unknown.
   * Only complete, unambiguous catalogs are returned, with upstream annotations.
   */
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
    // A tool that search hides and dispatch refuses (a pending traversal's
    // conflicting report, or a dispute) leaves the catalog unknown too.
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

  /** A digest of what a search reads, so a continuation sees one revision. */
  private searchRevision(server: string, tools: Map<string, Slot>): string {
    const listings = this.listings(server);
    if (listings.search?.seq === listings.seq) return listings.search.revision;
    const hash = createHash('sha256');
    for (const [name, slot] of tools) {
      // The exact text pagination serializes, in the key order search pages
      // it (schema identity sorts keys, the paged text does not): an omitted
      // description differs from an empty one.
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

  /** Withdraws every listing of a server; its sequence keeps counting. */
  private reset(server: string): void {
    const previous = this.servers.get(server);
    if (!previous) return;
    this.servers.delete(server);
    const fresh = this.listings(server);
    fresh.seq = previous.seq;
    fresh.consumed = previous.consumed;
    // Unanswered tickets stay bound, to nothing, so late answers are refused.
    for (const ticket of previous.issuedBy.keys())
      fresh.issuedBy.set(ticket, RETIRED);
  }

  /**
   * `visible`, when given, maps each tool the server's current listing
   * grants (an account route's hosted allowlist) to its current declaration
   * key: search shows only cached tools whose declaration matches it, and
   * its cursors are bound to that map too.
   */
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
      // Search shows only what the current grant listed.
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
        // The answer describes this catalog revision: a listing that changed
        // it before the answer is written withholds the answer.
        current: (): boolean =>
          this.servers.has(server) &&
          (grant === undefined || this.servers.get(server)?.grant === grant) &&
          this.searchRevision(server, this.current(server)) === revision,
      };
    }
    if (name === 'tool_call') {
      // A call is checked against declarations its own grant listed, never
      // an earlier grant's: a replaced grant needs a fresh listing first.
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

  /** Checks a call before approval; only `ok` may reach the approval prompt. */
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

  /** Keeps an earlier decision while its schema is current, else checks again. */
  confirm(
    checked: AntigravityExternalToolSchema,
    args: unknown,
    signal: AbortSignal,
  ): Promise<AntigravityExternalToolCallCheck> {
    return this.isCurrent(checked)
      ? Promise.resolve({ ok: true, entry: checked })
      : this.check(checked.server, checked.tool, args, signal);
  }

  /** False once a newer list changed the schema a check used. */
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
