import type { McpServerData } from '@canopy/protocol/mcp-servers';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mcpServerStoredSecretSlots,
  SAFE_MCP_SERVER_ID_RE,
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
 * The `mcp-server` family's document (CAN-10581 M-1a): per server id, per
 * slot, a non-empty stored value. Reserved only: nothing writes or reads it
 * until M-1b.
 */
export interface McpServerSecretsDocument {
  readonly version: 1;
  readonly servers: Readonly<
    Record<string, Readonly<Record<string, McpServerSecretsDocumentSlot>>>
  >;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The repository's server-file id rule (`McpServerDiskRepository.serverPath`).
function isServerFileId(id: string): boolean {
  return id.length <= 256 && SAFE_MCP_SERVER_ID_RE.test(id);
}

/**
 * Every server's stored-secret slots, the OAuth client secret included. An
 * empty value is left out, as the save resolver never keeps one.
 */
export function buildMcpServerSecretsDocument(
  servers: Iterable<McpServerData>,
): McpServerSecretsDocument {
  const entries: [string, Record<string, McpServerSecretsDocumentSlot>][] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    const id = server.definition.id;
    // No server file can have such an id, and one id is one record.
    if (!isServerFileId(id) || seen.has(id))
      throw new TypeError(INVALID_DOCUMENT);
    seen.add(id);
    // Slot names join unescaped segments, so two inputs can derive one name.
    // The last one wins before the empty filter, as in the in-process reader,
    // so the document holds exactly the non-empty values it serves. The save
    // resolver keeps the last non-empty one instead, so a shadowed value can
    // still resolve there; M-1d must verify every file slot reads back before
    // stripping a server's plaintext.
    const slots = new Map<string, McpServerSecretsDocumentSlot>();
    for (const { slot, value, destination } of mcpServerStoredSecretSlots(
      server,
    ))
      slots.set(slot, { value, destination });
    entries.push([
      id,
      Object.fromEntries(
        [...slots].filter(([, { value }]) => value.length > 0),
      ),
    ]);
  }
  return { version: 1, servers: Object.fromEntries(entries) };
}

/**
 * One server's held values by reference, as the in-process execution reader
 * maps a server file: the OAuth client secret is never mapped. The merge with
 * the server files is M-1b's.
 */
export function mcpServerSecretsDocumentValues(
  document: McpServerSecretsDocument,
  record: string,
): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  // Own ids only: an inherited name such as `constructor` is no server.
  const slots = new Map(Object.entries(document.servers)).get(record);
  for (const [slot, { value }] of Object.entries(slots ?? {}))
    if (slot !== MCP_OAUTH_CLIENT_SECRET_SLOT)
      values.set(storedSecretRef('mcp.server', record, slot), value);
  return values;
}

export function encodeMcpServerSecretsDocument(
  document: McpServerSecretsDocument,
): string {
  return JSON.stringify(document);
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
