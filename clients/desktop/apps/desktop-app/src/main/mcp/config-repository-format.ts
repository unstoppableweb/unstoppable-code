import type {
  McpServerFile,
  McpServerIndexEntry,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  isMcpServersIndexFile,
  normalizeMcpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';

type JsonObject = Record<string, unknown>;

export type McpConfigDocument = 'index' | 'server';
export type McpConfigUnusableState =
  | 'malformed'
  | 'unsupported'
  | 'unreadable'
  | 'orphaned';

const REFUSAL: Record<McpConfigUnusableState, string> = {
  malformed: 'is damaged',
  unsupported: 'uses an unsupported version',
  unreadable: 'could not be read',
  orphaned: 'is missing while server files remain',
};

/** Mutation refused because persisted state is unusable; nothing was written. */
export class McpConfigStateError extends Error {
  constructor(
    readonly document: McpConfigDocument,
    readonly state: McpConfigUnusableState,
    readonly detail: string,
  ) {
    super(
      `${document === 'index' ? 'The MCP server list' : 'The MCP server file'} ${REFUSAL[state]}, so it was not changed.`,
    );
    this.name = 'McpConfigStateError';
  }
}

export class McpConfigNotFoundError extends Error {
  constructor(readonly target: 'server' | 'config') {
    super(
      target === 'server'
        ? 'MCP server was not found.'
        : 'MCP configuration was not found.',
    );
    this.name = 'McpConfigNotFoundError';
  }
}

export class McpCuratedTransitionError extends Error {
  readonly code = 'curated_extensions_would_be_lost';

  constructor() {
    super(
      'This catalog change would discard saved data. Remove the device server explicitly, then add the replacement.',
    );
    this.name = 'McpCuratedTransitionError';
  }
}

export type DocumentRead = { text: string } | { error: unknown };

export async function readDocument(
  read: () => Promise<string>,
): Promise<DocumentRead> {
  try {
    return { text: await read() };
  } catch (error) {
    return { error };
  }
}

/** Only an ENOENT code proves absence; message text does not. */
export function isAbsentError(error: unknown): boolean {
  // Node filesystem errors can originate outside this realm (for example in
  // a VM host). Their code, not their prototype or message, proves absence.
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export type Classified<T> =
  | { kind: 'absent' }
  | { kind: 'valid'; value: T }
  | { kind: Exclude<McpConfigUnusableState, 'orphaned'>; detail: string };

export interface IndexDocument {
  raw: JsonObject;
  index: McpServersIndexFile;
}

export interface ServerDocument {
  raw: JsonObject;
  file: McpServerFile;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformed(detail: string): Classified<never> {
  return { kind: 'malformed', detail };
}

function hasDuplicate(ids: string[]): boolean {
  return new Set(ids).size !== ids.length;
}

function parseEnvelope(read: DocumentRead): Classified<JsonObject> {
  if ('error' in read) {
    return isAbsentError(read.error)
      ? { kind: 'absent' }
      : {
          kind: 'unreadable',
          detail:
            read.error instanceof Error ? read.error.message : 'read failed',
        };
  }
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return malformed('invalid JSON');
  }
  if (!isJsonObject(value)) return malformed('not a JSON object');
  if (value.version === 1) return { kind: 'valid', value };
  return typeof value.version === 'number'
    ? { kind: 'unsupported', detail: `version ${String(value.version)}` }
    : malformed('missing version');
}

const isOptional = (value: unknown, allowed: readonly unknown[]): boolean =>
  value === undefined || allowed.includes(value);

function indexEntryProblem(entry: McpServerIndexEntry): string | undefined {
  if (hasDuplicate(entry.configs.map((config) => config.id)))
    return `duplicate config ids for ${entry.id}`;
  if (
    !isOptional(entry.scope, ['device', 'account']) ||
    !isOptional(entry.authHandler, ['canopy', 'provider', 'account']) ||
    !['undefined', 'string'].includes(typeof entry.accountConnectionId) ||
    !['undefined', 'string'].includes(typeof entry.urlHost) ||
    !['undefined', 'string'].includes(typeof entry.urlScheme)
  )
    return `invalid routing fields for ${entry.id}`;
  return undefined;
}

/** The display fallback accepts legacy envelopes even when a row fails this check. */
export function isClassifiableIndexEntry(entry: unknown): boolean {
  const envelope: unknown = { version: 1, servers: [entry] };
  if (!isMcpServersIndexFile(envelope)) return false;
  const [row] = envelope.servers;
  return row !== undefined && indexEntryProblem(row) === undefined;
}

function indexProblem(value: JsonObject): string | undefined {
  if (!isMcpServersIndexFile(value)) return 'invalid server entries';
  if (hasDuplicate(value.servers.map((entry) => entry.id)))
    return 'duplicate server ids';
  for (const entry of value.servers) {
    const problem = indexEntryProblem(entry);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

export function classifyIndexDocument(
  read: DocumentRead,
): Classified<IndexDocument> {
  const parsed = parseEnvelope(read);
  if (parsed.kind !== 'valid') return parsed;
  const raw = parsed.value;
  const problem = indexProblem(raw);
  if (problem !== undefined || !isMcpServersIndexFile(raw))
    return malformed(problem ?? 'invalid server entries');
  return { kind: 'valid', value: { raw, index: raw } };
}

export function classifyServerDocument(
  read: DocumentRead,
  id: string,
): Classified<ServerDocument> {
  const parsed = parseEnvelope(read);
  if (parsed.kind !== 'valid') return parsed;
  let file: McpServerFile;
  try {
    file = normalizeMcpServerFile(parsed.value, id);
  } catch (error) {
    return malformed(error instanceof Error ? error.message : 'invalid server');
  }
  if (file.server.definition.id !== id) return malformed('identity mismatch');
  if (hasDuplicate(file.server.configs.map((config) => config.id)))
    return malformed('duplicate config ids');
  return { kind: 'valid', value: { raw: parsed.value, file } };
}

/** Absent state is `undefined`; any other unusable state refuses the mutation. */
export function requireMutableState<T>(
  document: McpConfigDocument,
  state: Classified<T>,
): T | undefined {
  if (state.kind === 'absent') return undefined;
  if (state.kind === 'valid') return state.value;
  throw new McpConfigStateError(document, state.kind, state.detail);
}
