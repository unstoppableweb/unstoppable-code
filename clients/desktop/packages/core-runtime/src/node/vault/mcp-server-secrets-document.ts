import { Buffer } from 'node:buffer';
import {
  isMcpServerVaultSlot,
  type McpServerData,
  type McpServerVaultGeneration,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mapMcpServerStoredSecretValues,
  mcpServerStoredSecretSlotsLazy,
  SAFE_MCP_SERVER_ID_RE,
  type McpServerLazySecretSlot,
} from '../catalog/mcp-server-security';
import { storedSecretRef } from '../execution-secrets/stored-secret-ref';

const INVALID_DOCUMENT = 'Invalid MCP server secrets document.';
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface McpServerSecretsDocumentSlot {
  readonly value: string;
  readonly destination?: string;
}

export type McpServerSecretsDocumentVersion = 1 | 2;

export const MCP_SERVER_SECRETS_STRIPPED_VERSION = 2;

export interface McpServerSecretsDocument {
  readonly version: McpServerSecretsDocumentVersion;
  readonly servers: Readonly<
    Record<string, Readonly<Record<string, McpServerSecretsDocumentSlot>>>
  >;
}

export interface McpServerSecretsStore {
  readonly maxBytes: number;
  read(): Promise<McpServerSecretsDocument | null>;
  write(document: McpServerSecretsDocument): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isServerFileId(id: string): boolean {
  return id.length <= 256 && SAFE_MCP_SERVER_ID_RE.test(id);
}

export type McpServerSecretsEntrySlots = Readonly<
  Record<string, McpServerSecretsDocumentSlot>
>;

export interface McpServerSecretsEntry {
  readonly slots: McpServerSecretsEntrySlots;
  readonly bytes: number;
}

export const MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES = Buffer.byteLength(
  '{"version":1,"servers":{}}',
  'utf8',
);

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

export function mcpServerVaultKey(
  generation: McpServerVaultGeneration,
  slot: string,
): string | undefined {
  if (generation === null) return undefined;
  return generation === undefined ? slot : `${generation}:${slot}`;
}

export function mcpServerEntryGeneration(
  document: McpServerSecretsDocument,
  generation: McpServerVaultGeneration,
): McpServerVaultGeneration {
  return document.version === MCP_SERVER_SECRETS_STRIPPED_VERSION
    ? generation
    : undefined;
}

export function mcpServerSecretsEntry(
  id: string,
  server: McpServerData,
  maxBytes: number,
  generation?: string,
): McpServerSecretsEntry | undefined {
  if (!isServerFileId(id)) throw new TypeError(INVALID_DOCUMENT);
  const last = new Map<string, McpServerLazySecretSlot>();
  for (const slot of mcpServerStoredSecretSlotsLazy(server))
    last.set(slot.slot, slot);
  const slots: [string, McpServerSecretsDocumentSlot][] = [];
  let bytes = entryHeadBytes(id) + 1;
  for (const [slot, { value, destination }] of last) {
    if (value.length === 0) continue;
    const name = generation === undefined ? slot : `${generation}:${slot}`;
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

export function mcpServerSecretsEncodedEntryBytes(
  id: string,
  slots: McpServerSecretsEntrySlots,
): number {
  const bytes = mcpServerSecretsHeldEntryBytes(id, slots, Infinity) ?? 0;
  return bytes > 0 ? bytes : entryHeadBytes(id) + 2;
}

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

export function buildMcpServerSecretsDocument(
  servers: Iterable<McpServerData>,
): McpServerSecretsDocument {
  const entries: [string, McpServerSecretsEntrySlots][] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    const id = server.definition.id;
    if (seen.has(id)) throw new TypeError(INVALID_DOCUMENT);
    seen.add(id);
    const entry = mcpServerSecretsEntry(id, server, Infinity);
    if (entry !== undefined) entries.push([id, entry.slots]);
  }
  return { version: 1, servers: Object.fromEntries(entries) };
}

export function heldMcpServerSecrets(
  document: McpServerSecretsDocument,
  record: string,
): McpServerSecretsEntrySlots | undefined {
  return new Map(Object.entries(document.servers)).get(record);
}

export function mergeMcpServerSecrets(
  id: string,
  server: McpServerData,
  document: McpServerSecretsDocument,
  marked: McpServerVaultSlots,
  generation: McpServerVaultGeneration,
): McpServerData {
  const held = heldMcpServerSecrets(document, id);
  if (
    held === undefined ||
    document.version !== MCP_SERVER_SECRETS_STRIPPED_VERSION
  )
    return server;
  const slots = new Map(Object.entries(held));
  return mapMcpServerStoredSecretValues(
    server,
    ({ slot, value, destination }) => {
      if (value.length > 0 || !isMcpServerVaultSlot(marked, slot)) return value;
      const key = mcpServerVaultKey(generation, slot);
      const entry = key === undefined ? undefined : slots.get(key);
      return entry !== undefined && entry.destination === destination
        ? entry.value
        : value;
    },
  );
}

export function withMcpServerSecrets(
  document: McpServerSecretsDocument,
  id: string,
  slots: McpServerSecretsEntrySlots | undefined,
): McpServerSecretsDocument {
  const servers = new Map(Object.entries(document.servers));
  if (slots !== undefined && Object.keys(slots).length > 0)
    servers.set(id, slots);
  else servers.delete(id);
  return { version: document.version, servers: Object.fromEntries(servers) };
}

function sameRecordKeys(a: object, b: object): boolean {
  return Object.keys(a).length === Object.keys(b).length;
}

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

export function sameMcpServerSecretsDocument(
  a: McpServerSecretsDocument,
  b: McpServerSecretsDocument,
): boolean {
  if (a.version !== b.version || !sameRecordKeys(a.servers, b.servers))
    return false;
  const otherServers = new Map(Object.entries(b.servers));
  for (const [id, slots] of Object.entries(a.servers)) {
    const other = otherServers.get(id);
    if (other === undefined || !sameMcpServerSecretsEntry(slots, other))
      return false;
  }
  return true;
}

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

function* slotsJson(slots: McpServerSecretsEntrySlots): Generator<string> {
  let separator = '{';
  for (const [slot, entry] of Object.entries(slots)) {
    yield slotPiece(separator, slot, entry);
    separator = ',';
  }
  yield separator === '{' ? '{}' : '}';
}

function* documentJson(document: McpServerSecretsDocument): Generator<string> {
  yield `{"version":${String(document.version)},"servers":{`;
  let separator = '';
  for (const [id, slots] of Object.entries(document.servers)) {
    yield `${separator}${JSON.stringify(id)}:`;
    yield* slotsJson(slots);
    separator = ',';
  }
  yield '}}';
}

export function encodeMcpServerSecretsDocument(
  document: McpServerSecretsDocument,
  maxBytes: number,
): Buffer | undefined {
  const pieces: string[] = [];
  let bytes = 0;
  for (const piece of documentJson(document)) {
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

export function decodeMcpServerSecretsDocument(
  material: Uint8Array,
): McpServerSecretsDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(material));
  } catch {
    throw new Error(INVALID_DOCUMENT);
  }
  if (
    !isRecord(parsed) ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    !isRecord(parsed.servers)
  )
    throw new Error(INVALID_DOCUMENT);
  const version: McpServerSecretsDocumentVersion = parsed.version === 2 ? 2 : 1;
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
  return { version, servers: Object.fromEntries(servers) };
}
