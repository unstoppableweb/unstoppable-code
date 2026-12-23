import { Buffer } from 'node:buffer';
import type { McpServerData } from '@canopy/protocol/mcp-servers';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mapMcpServerStoredSecretValues,
  mcpServerStoredSecretSlotsLazy,
  SAFE_MCP_SERVER_ID_RE,
  type McpServerLazySecretSlot,
} from '../catalog/mcp-server-security';
import { storedSecretRef } from '../execution-secrets/stored-secret-ref';

const INVALID_DOCUMENT = 'Invalid MCP server secrets document.';
// Fatal: a lenient decode turns invalid bytes in a value into U+FFFD and
// accepts an altered secret. A BOM stays, so `JSON.parse` refuses it.
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One stored value and the destination its saved reference is bound to. */
export interface McpServerSecretsDocumentSlot {
  readonly value: string;
  readonly destination?: string;
}

/**
 * The `mcp-server` family's document (CAN-10581): per server id, per slot, a
 * non-empty stored value. The daemon's MCP server repository writes it with
 * each save (M-1b); the server files keep their plaintext until M-1d.
 */
export interface McpServerSecretsDocument {
  readonly version: 1;
  readonly servers: Readonly<
    Record<string, Readonly<Record<string, McpServerSecretsDocumentSlot>>>
  >;
}

/**
 * The `mcp-server` family's one document as the MCP server repository reads
 * and replaces it (CAN-10581 M-1b), always inside the repository's disk turn.
 */
export interface McpServerSecretsStore {
  /** The encoded document's bound in UTF-8 bytes (the family row's). */
  readonly maxBytes: number;
  /** The document, or null when none is stored; throws when it can't be read. */
  read(): Promise<McpServerSecretsDocument | null>;
  /**
   * Replaces the whole document; throws unless the write committed. One
   * over `maxBytes` is refused unwritten, its encoding stopped at the bound.
   */
  write(document: McpServerSecretsDocument): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The repository's server-file id rule (`McpServerDiskRepository.serverPath`).
function isServerFileId(id: string): boolean {
  return id.length <= 256 && SAFE_MCP_SERVER_ID_RE.test(id);
}

/** One server's entry: its slots by name. */
export type McpServerSecretsEntrySlots = Readonly<
  Record<string, McpServerSecretsDocumentSlot>
>;

/** One server's entry and the bytes it adds to an encoded document. */
export interface McpServerSecretsEntry {
  readonly slots: McpServerSecretsEntrySlots;
  /**
   * The UTF-8 bytes of `"id":{…}` in the encoded document, without the comma
   * before it; 0 for an entry with no value, which is dropped, not held.
   */
  readonly bytes: number;
}

/** The encoded bytes of a document with no server entry. */
export const MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES = Buffer.byteLength(
  '{"version":1,"servers":{}}',
  'utf8',
);

// One slot as `JSON.stringify` encodes it inside its server's entry; the
// builder and the encoder both count these pieces, so their bytes agree.
// Exact: `JSON.stringify` escapes lone surrogates, so each piece is
// well-formed and encodes to `Buffer.byteLength` bytes.
function slotPiece(
  separator: string,
  slot: string,
  entry: McpServerSecretsDocumentSlot,
): string {
  return `${separator}${JSON.stringify(slot)}:${JSON.stringify(entry)}`;
}

function entryHeadBytes(id: string): number {
  return Buffer.byteLength(`${JSON.stringify(id)}:`, 'utf8');
}

/**
 * Server `id`'s entry from `server`'s non-empty stored-secret values, the
 * OAuth client secret included, or undefined once its encoding passes
 * `maxBytes`. Destinations are encoded one slot at a time against the bound,
 * so an oversized entry is never built whole.
 */
export function mcpServerSecretsEntry(
  id: string,
  server: McpServerData,
  maxBytes: number,
): McpServerSecretsEntry | undefined {
  // No server file can have such an id.
  if (!isServerFileId(id)) throw new TypeError(INVALID_DOCUMENT);
  // Slot names join unescaped segments, so two inputs can derive one name.
  // The last one wins before the empty filter, as in the in-process reader,
  // so the document holds exactly the non-empty values it serves. The save
  // resolver keeps the last non-empty one instead, so a shadowed value can
  // still resolve there; M-1d must verify every file slot reads back before
  // stripping a server's plaintext.
  const last = new Map<string, McpServerLazySecretSlot>();
  for (const slot of mcpServerStoredSecretSlotsLazy(server))
    last.set(slot.slot, slot);
  const slots: [string, McpServerSecretsDocumentSlot][] = [];
  // The head and the closing brace are counted from the first slot on.
  let bytes = entryHeadBytes(id) + 1;
  for (const [name, { value, destination }] of last) {
    if (value.length === 0) continue;
    const entry = { value, destination: destination() };
    bytes += Buffer.byteLength(
      slotPiece(slots.length === 0 ? '{' : ',', name, entry),
      'utf8',
    );
    if (bytes > maxBytes) return undefined;
    slots.push([name, entry]);
  }
  if (slots.length === 0) return { slots: {}, bytes: 0 };
  return { slots: Object.fromEntries(slots), bytes };
}

/**
 * The bytes server `id`'s held `slots` add to an encoded document, as
 * {@link McpServerSecretsEntry.bytes} counts them, or undefined once they
 * pass `maxBytes`.
 */
export function mcpServerSecretsHeldEntryBytes(
  id: string,
  slots: McpServerSecretsEntrySlots,
  maxBytes: number,
): number | undefined {
  let bytes = entryHeadBytes(id) + 1;
  let separator = '{';
  for (const [slot, entry] of Object.entries(slots)) {
    bytes += Buffer.byteLength(slotPiece(separator, slot, entry), 'utf8');
    if (bytes > maxBytes) return undefined;
    separator = ',';
  }
  return separator === '{' ? 0 : bytes;
}

/**
 * The bytes `"id":{…}` takes in an encoded document, an empty `{}` included,
 * as {@link encodeMcpServerSecretsDocument} counts them.
 */
export function mcpServerSecretsEncodedEntryBytes(
  id: string,
  slots: McpServerSecretsEntrySlots,
): number {
  const bytes = mcpServerSecretsHeldEntryBytes(id, slots, Infinity) ?? 0;
  return bytes > 0 ? bytes : entryHeadBytes(id) + 2;
}

/**
 * The UTF-8 bytes of the document's encoding, as
 * {@link encodeMcpServerSecretsDocument} counts them, without building it.
 */
export function mcpServerSecretsDocumentBytes(
  document: McpServerSecretsDocument,
): number {
  let bytes = MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES;
  let comma = 0;
  for (const [id, slots] of Object.entries(document.servers)) {
    bytes += comma + mcpServerSecretsEncodedEntryBytes(id, slots);
    comma = 1;
  }
  return bytes;
}

/**
 * Every server's stored-secret slots, the OAuth client secret included. An
 * empty value is left out, as the save resolver never keeps one.
 */
export function buildMcpServerSecretsDocument(
  servers: Iterable<McpServerData>,
): McpServerSecretsDocument {
  const entries: [string, McpServerSecretsEntrySlots][] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    const id = server.definition.id;
    // One id is one record.
    if (seen.has(id)) throw new TypeError(INVALID_DOCUMENT);
    seen.add(id);
    const entry = mcpServerSecretsEntry(id, server, Infinity);
    if (entry !== undefined) entries.push([id, entry.slots]);
  }
  return { version: 1, servers: Object.fromEntries(entries) };
}

/** Server `record`'s held entry, if the document holds one. */
export function heldMcpServerSecrets(
  document: McpServerSecretsDocument,
  record: string,
): McpServerSecretsEntrySlots | undefined {
  // Own ids only: an inherited name such as `constructor` is no server.
  return new Map(Object.entries(document.servers)).get(record);
}

/**
 * CAN-10581: server `id`'s file merged with its document entry. The file is
 * the structure, so a slot it lacks is never added, and a non-empty file
 * value wins. `emptySlots` says what an empty file slot means:
 * - `cleared` (M-1b): no file is stripped yet, so an empty slot is a cleared
 *   value (a save whose vault write failed, main's fallback writers, an
 *   older build) and reads empty. Any entry for it is stale; the server's
 *   next save or value read, or the import, drops it.
 * - `stripped` (M-1d turns it on with the strip): an empty slot takes the
 *   entry bound to the slot's current destination, and otherwise stays
 *   empty.
 */
export function mergeMcpServerSecrets(
  id: string,
  server: McpServerData,
  document: McpServerSecretsDocument,
  emptySlots: 'cleared' | 'stripped',
): McpServerData {
  const held = heldMcpServerSecrets(document, id);
  if (held === undefined || emptySlots === 'cleared') return server;
  const slots = new Map(Object.entries(held));
  return mapMcpServerStoredSecretValues(
    server,
    ({ slot, value, destination }) => {
      if (value.length > 0) return value;
      const entry = slots.get(slot);
      return entry !== undefined && entry.destination === destination
        ? entry.value
        : value;
    },
  );
}

/**
 * The document with server `id`'s entry replaced by `slots`, or dropped when
 * `slots` is undefined or empty. Every other server's entry is kept as it was.
 */
export function withMcpServerSecrets(
  document: McpServerSecretsDocument,
  id: string,
  slots: McpServerSecretsEntrySlots | undefined,
): McpServerSecretsDocument {
  const servers = new Map(Object.entries(document.servers));
  if (slots !== undefined && Object.keys(slots).length > 0)
    servers.set(id, slots);
  else servers.delete(id);
  return { version: 1, servers: Object.fromEntries(servers) };
}

function sameRecordKeys(a: object, b: object): boolean {
  return Object.keys(a).length === Object.keys(b).length;
}

/**
 * Whether two entries hold the same values and destinations; an empty or
 * missing entry matches only another missing one, as the document drops it.
 */
export function sameMcpServerSecretsEntry(
  a: McpServerSecretsEntrySlots | undefined,
  b: McpServerSecretsEntrySlots | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (!sameRecordKeys(a, b)) return false;
  const other = new Map(Object.entries(b));
  for (const [slot, { value, destination }] of Object.entries(a)) {
    const held = other.get(slot);
    if (
      held === undefined ||
      held.value !== value ||
      held.destination !== destination
    )
      return false;
  }
  return true;
}

/**
 * Whether two documents hold the same values and destinations. Compared by
 * field, not by encoding: slot destinations repeat command data, so encoding
 * both on every disk turn would allocate the expanded document twice.
 */
export function sameMcpServerSecretsDocument(
  a: McpServerSecretsDocument,
  b: McpServerSecretsDocument,
): boolean {
  if (!sameRecordKeys(a.servers, b.servers)) return false;
  const otherServers = new Map(Object.entries(b.servers));
  for (const [id, slots] of Object.entries(a.servers)) {
    const other = otherServers.get(id);
    if (other === undefined || !sameMcpServerSecretsEntry(slots, other))
      return false;
  }
  return true;
}

/**
 * One server's held values by reference, as the in-process execution reader
 * maps a server file: the OAuth client secret is never mapped.
 */
export function mcpServerSecretsDocumentValues(
  document: McpServerSecretsDocument,
  record: string,
): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const [slot, { value }] of Object.entries(
    heldMcpServerSecrets(document, record) ?? {},
  ))
    if (slot !== MCP_OAUTH_CLIENT_SECRET_SLOT)
      values.set(storedSecretRef('mcp.server', record, slot), value);
  return values;
}

// `JSON.stringify` of one server's slots, piece by piece. Slot destinations
// repeat command data, so a document can encode far larger than it is held;
// the pieces let a bound stop the encoding long before it gets there.
function* slotsJson(slots: McpServerSecretsEntrySlots): Generator<string> {
  let separator = '{';
  for (const [slot, entry] of Object.entries(slots)) {
    yield slotPiece(separator, slot, entry);
    separator = ',';
  }
  yield separator === '{' ? '{}' : '}';
}

function* documentJson(document: McpServerSecretsDocument): Generator<string> {
  yield '{"version":1,"servers":{';
  let separator = '';
  for (const [id, slots] of Object.entries(document.servers)) {
    yield `${separator}${JSON.stringify(id)}:`;
    yield* slotsJson(slots);
    separator = ',';
  }
  yield '}}';
}

/**
 * The document's UTF-8 JSON, or undefined once it passes `maxBytes`: the
 * encoding stops there, so an oversized document is never built whole.
 */
export function encodeMcpServerSecretsDocument(
  document: McpServerSecretsDocument,
  maxBytes: number,
): Buffer | undefined {
  const pieces: string[] = [];
  let bytes = 0;
  for (const piece of documentJson(document)) {
    // Exact: `JSON.stringify` escapes lone surrogates, so each piece is
    // well-formed and encodes to this many bytes.
    bytes += Buffer.byteLength(piece, 'utf8');
    if (bytes > maxBytes) return undefined;
    pieces.push(piece);
  }
  return Buffer.from(pieces.join(''), 'utf8');
}

function decodeSlot(value: unknown): McpServerSecretsDocumentSlot {
  if (
    !isRecord(value) ||
    typeof value.value !== 'string' ||
    value.value.length === 0
  )
    throw new Error(INVALID_DOCUMENT);
  const { destination } = value;
  if (destination === undefined) return { value: value.value };
  if (typeof destination !== 'string') throw new Error(INVALID_DOCUMENT);
  return { value: value.value, destination };
}

/**
 * Decodes the document strictly. Any failure throws one fixed error with no
 * cause: a `JSON.parse` message can echo values.
 */
export function decodeMcpServerSecretsDocument(
  material: Uint8Array,
): McpServerSecretsDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(material));
  } catch {
    throw new Error(INVALID_DOCUMENT);
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.servers))
    throw new Error(INVALID_DOCUMENT);
  const servers: [string, Record<string, McpServerSecretsDocumentSlot>][] = [];
  for (const [id, slots] of Object.entries(parsed.servers)) {
    if (!isServerFileId(id) || !isRecord(slots))
      throw new Error(INVALID_DOCUMENT);
    servers.push([
      id,
      Object.fromEntries(
        Object.entries(slots).map(([slot, entry]) => {
          if (slot.length === 0) throw new Error(INVALID_DOCUMENT);
          return [slot, decodeSlot(entry)];
        }),
      ),
    ]);
  }
  return { version: 1, servers: Object.fromEntries(servers) };
}
