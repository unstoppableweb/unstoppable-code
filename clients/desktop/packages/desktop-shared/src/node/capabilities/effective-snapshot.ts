import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  ListToolsResultSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { selectionEntryIds } from '@canopy/protocol/canopy-core';

const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_BINDING_BYTES = 4096;
const DIGEST = /^[a-f0-9]{64}$/;

export const EFFECTIVE_CAPABILITY_SNAPSHOT_VERSION = 1;

export type EffectiveCapabilityOrigin = 'chat' | 'default';

export interface EffectiveCapabilitySelections {
  readonly chat: readonly string[];
  readonly effective: readonly {
    readonly entryId: string;
    readonly origin: EffectiveCapabilityOrigin;
  }[];
  readonly optedOut: readonly string[];
  readonly packageOverlayDigest: string | null;
}

export interface EffectiveCapabilityGrants {
  readonly toolSurface: string;
  readonly appTools: readonly string[];
  readonly codeGraph?: boolean | undefined;
  readonly feed: boolean;
  readonly deferredTools: boolean;
  readonly delegation: boolean;
  readonly planMode: boolean;
  readonly approvalMode: string;
  readonly childInheritance: 'none';
}

export interface EffectiveCapabilityContent {
  readonly skills: readonly string[];
  readonly commands: readonly string[];
  readonly files: Readonly<Record<string, string>>;
  readonly fingerprint: string;
}

export interface EffectiveCapabilityMcpServer {
  readonly name: string;
  readonly role: 'app' | 'selected';
  readonly transport: 'http' | 'stdio';
  readonly identity: string;
  readonly tools: readonly Tool[] | null;
  readonly unavailable?: string;
}

export interface EffectiveCapabilityOmission {
  readonly subject: string;
  readonly reason: string;
}

export interface EffectiveCapabilitySnapshot {
  readonly version: typeof EFFECTIVE_CAPABILITY_SNAPSHOT_VERSION;
  readonly harness: string;
  readonly runtimeVersion: string;
  readonly selections: EffectiveCapabilitySelections;
  readonly grants: EffectiveCapabilityGrants;
  readonly content: EffectiveCapabilityContent;
  readonly mcp: readonly EffectiveCapabilityMcpServer[];
  readonly omitted: readonly EffectiveCapabilityOmission[];
  readonly complete: boolean;
  readonly sourceInputSchemas?: 1;
}

export interface EffectiveCapabilityBinding {
  readonly version: 1;
  readonly harness: string;
  readonly nativeSessionId: string;
  readonly digest: string;
  readonly generation: number;
  readonly previousDigest: string | null;
  readonly reset?: true;
}

interface SelectionRefs {
  collectionIds?: readonly string[];
  skillRefs?: readonly { sourceId: string; skillName: string }[];
  pluginRefs?: readonly { marketplaceId: string; pluginName: string }[];
  mcpServerRefs?: readonly { serverId: string; configId: string }[];
}

function ids(value: SelectionRefs | null | undefined): string[] {
  return selectionEntryIds({
    collectionIds: [...(value?.collectionIds ?? [])],
    skillRefs: [...(value?.skillRefs ?? [])],
    pluginRefs: [...(value?.pluginRefs ?? [])],
    mcpServerRefs: [...(value?.mcpServerRefs ?? [])],
  });
}

export function effectiveCapabilitySelections(input: {
  chat: SelectionRefs | null | undefined;
  effective: SelectionRefs | null | undefined;
  optedOut: SelectionRefs | null | undefined;
  packageOverlay: unknown;
}): EffectiveCapabilitySelections {
  const chat = ids(input.chat);
  const own = new Set(chat);
  return {
    chat,
    effective: ids(input.effective).map((entryId) => ({
      entryId,
      origin: own.has(entryId) ? 'chat' : 'default',
    })),
    optedOut: ids(input.optedOut),
    packageOverlayDigest:
      input.packageOverlay === undefined || input.packageOverlay === null
        ? null
        : effectiveCapabilityDigest(input.packageOverlay),
  };
}

export function canonicalEffectiveCapability(
  value: unknown,
  depth = 0,
): string {
  return canonicalJson(value, 64, depth);
}

export function canonicalJson(
  value: unknown,
  maxDepth: number,
  depth = 0,
): string {
  if (depth > maxDepth)
    throw new Error('Capability snapshot is too deeply nested.');
  if (value === null || value === undefined) return 'null';
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item, maxDepth, depth + 1)).join(',')}]`;
  if (typeof value !== 'object')
    throw new Error('Capability snapshot contains unsupported data.');
  return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([key, item]) =>
        `${JSON.stringify(key)}:${canonicalJson(item, maxDepth, depth + 1)}`,
    )
    .join(',')}}`;
}

export const SOURCE_INPUT_SCHEMA_META = 'canopy/sourceInputSchema';

export function sourceInputSchemaMeta(
  inputSchemaDigest: string,
  upstreamMeta: boolean,
  upstreamValue?: unknown,
): {
  readonly inputSchema: string;
  readonly upstreamMeta: boolean;
  readonly upstreamValue?: unknown;
} {
  return {
    inputSchema: inputSchemaDigest,
    upstreamMeta,
    ...(upstreamValue === undefined ? {} : { upstreamValue }),
  };
}

function recordedSourceInputSchema(
  value: unknown,
): value is { inputSchema: string; upstreamMeta: boolean } {
  return (
    isRecord(value) &&
    typeof value.inputSchema === 'string' &&
    /^[a-f0-9]{64}$/.test(value.inputSchema) &&
    typeof value.upstreamMeta === 'boolean'
  );
}

export function recordsSourceInputSchemas(
  snapshot: EffectiveCapabilitySnapshot,
): boolean {
  return snapshot.sourceInputSchemas === 1;
}

export function withoutSourceInputSchemas(
  snapshot: EffectiveCapabilitySnapshot,
): EffectiveCapabilitySnapshot {
  if (!recordsSourceInputSchemas(snapshot)) return snapshot;
  const { sourceInputSchemas: _marker, ...earlier } = snapshot;
  void _marker;
  return {
    ...earlier,
    mcp: snapshot.mcp.map((server) =>
      server.tools === null
        ? server
        : { ...server, tools: withoutSourceInputSchemaTools(server.tools) },
    ),
  };
}

export function withoutSourceInputSchemaTools(tools: readonly Tool[]): Tool[] {
  return tools.map((tool): Tool => {
    const recorded = isRecord(tool._meta)
      ? tool._meta[SOURCE_INPUT_SCHEMA_META]
      : undefined;
    if (!isRecord(tool._meta) || !recordedSourceInputSchema(recorded))
      return tool;
    const { [SOURCE_INPUT_SCHEMA_META]: _recorded, ...rest } = tool._meta;
    void _recorded;
    const { _meta: _dropped, ...declaration } = tool;
    void _dropped;
    const restored =
      isRecord(recorded) && 'upstreamValue' in recorded
        ? { ...rest, [SOURCE_INPUT_SCHEMA_META]: recorded.upstreamValue }
        : rest;
    return recorded.upstreamMeta || Object.keys(restored).length > 0
      ? { ...declaration, _meta: restored }
      : declaration;
  });
}

export function effectiveCapabilityDigest(value: unknown): string {
  const text = canonicalEffectiveCapability(value);
  if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES)
    throw new Error('Capability snapshot exceeds the size limit.');
  return createHash('sha256').update(text).digest('hex');
}

export function matchesCapabilityBinding(
  prior: {
    readonly snapshot: EffectiveCapabilitySnapshot;
    readonly binding: Pick<EffectiveCapabilityBinding, 'digest'>;
  },
  captured: EffectiveCapabilitySnapshot,
): boolean {
  const comparable = recordsSourceInputSchemas(prior.snapshot)
    ? captured
    : withoutSourceInputSchemas(captured);
  return (
    effectiveCapabilityDigest({
      ...comparable,
      grants: {
        ...comparable.grants,
        codeGraph: prior.snapshot.grants.codeGraph,
      },
    }) === prior.binding.digest
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function missing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function bindingName(harness: string, nativeSessionId: string): string {
  return `${effectiveCapabilityDigest({ harness, nativeSessionId })}.json`;
}

async function atomicJson(
  directory: string,
  name: string,
  value: unknown,
  signal: AbortSignal,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('Capability snapshot storage is invalid.');
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, canonicalEffectiveCapability(value), {
      mode: 0o600,
      flag: 'wx',
    });
    signal.throwIfAborted();
    await rename(temporary, join(directory, name));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readBounded(
  file: string,
  limit: number,
): Promise<string | undefined> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > limit)
      throw new Error('Capability snapshot record is invalid.');
    return await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function parseBinding(
  text: string,
  harness: string,
  nativeSessionId: string,
): EffectiveCapabilityBinding {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.harness !== harness ||
    value.nativeSessionId !== nativeSessionId ||
    typeof value.digest !== 'string' ||
    !DIGEST.test(value.digest) ||
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    !(
      value.previousDigest === null ||
      (typeof value.previousDigest === 'string' &&
        DIGEST.test(value.previousDigest))
    ) ||
    (value.reset !== undefined && value.reset !== true)
  )
    throw new Error('Capability snapshot binding is invalid.');
  return {
    version: 1,
    harness,
    nativeSessionId,
    digest: value.digest,
    generation: value.generation,
    previousDigest: value.previousDigest,
    ...(value.reset === true ? { reset: true } : {}),
  };
}

export async function readEffectiveCapabilitySnapshot(
  root: string,
  harness: string,
  nativeSessionId: string,
): Promise<
  | {
      binding: EffectiveCapabilityBinding;
      snapshot: EffectiveCapabilitySnapshot;
    }
  | undefined
> {
  const bindingText = await readBounded(
    join(root, 'capability-bindings', bindingName(harness, nativeSessionId)),
    MAX_BINDING_BYTES,
  );
  if (bindingText === undefined) return undefined;
  const binding = parseBinding(bindingText, harness, nativeSessionId);
  const text = await readBounded(
    join(root, 'capability-snapshots', `${binding.digest}.json`),
    MAX_SNAPSHOT_BYTES,
  );
  if (text === undefined)
    throw new Error('Capability snapshot is missing for its binding.');
  const raw: unknown = JSON.parse(text);
  if (effectiveCapabilityDigest(raw) !== binding.digest)
    throw new Error('Capability snapshot changed on disk.');
  const snapshot = parseEffectiveCapabilitySnapshot(raw);
  if (snapshot.harness !== harness)
    throw new Error('Capability snapshot belongs to another harness.');
  return { binding, snapshot };
}

const IdsSchema = z.array(z.string().min(1).max(1024)).max(4096);
const SnapshotSchema = z.strictObject({
  version: z.literal(EFFECTIVE_CAPABILITY_SNAPSHOT_VERSION),
  harness: z.string().min(1).max(64),
  runtimeVersion: z.string().max(128),
  selections: z.strictObject({
    chat: IdsSchema,
    effective: z
      .array(
        z.strictObject({
          entryId: z.string().min(1).max(1024),
          origin: z.enum(['chat', 'default']),
        }),
      )
      .max(4096),
    optedOut: IdsSchema,
    packageOverlayDigest: z.string().regex(DIGEST).nullable(),
  }),
  grants: z.strictObject({
    toolSurface: z.string().max(128),
    appTools: IdsSchema,
    codeGraph: z.boolean().optional(),
    feed: z.boolean(),
    deferredTools: z.boolean(),
    delegation: z.boolean(),
    planMode: z.boolean(),
    approvalMode: z.string().max(64),
    childInheritance: z.literal('none'),
  }),
  content: z.strictObject({
    skills: IdsSchema,
    commands: IdsSchema,
    files: z.record(z.string().max(4096), z.string().regex(DIGEST)),
    fingerprint: z.string().regex(DIGEST),
  }),
  mcp: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(256),
        role: z.enum(['app', 'selected']),
        transport: z.enum(['http', 'stdio']),
        identity: z.string().min(1).max(1024),
        tools: z.array(z.unknown()).max(5000).nullable(),
        unavailable: z.string().max(1024).optional(),
      }),
    )
    .max(64),
  omitted: z
    .array(
      z.strictObject({
        subject: z.string().max(1024),
        reason: z.string().max(4096),
      }),
    )
    .max(4096),
  complete: z.boolean(),
  sourceInputSchemas: z.literal(1).optional(),
});

export function parseEffectiveCapabilitySnapshot(
  value: unknown,
): EffectiveCapabilitySnapshot {
  const parsed = SnapshotSchema.safeParse(value);
  if (!parsed.success)
    throw new Error('Capability snapshot version is unavailable.');
  const mcp = parsed.data.mcp.map((server): EffectiveCapabilityMcpServer => {
    if (server.tools === null) return { ...server, tools: null };
    const tools = ListToolsResultSchema.safeParse({ tools: server.tools });
    if (!tools.success)
      throw new Error('Capability snapshot MCP tools are invalid.');
    return { ...server, tools: tools.data.tools };
  });
  return { ...parsed.data, mcp };
}

export function saveEffectiveCapabilitySnapshot(
  root: string,
  nativeSessionId: string,
  snapshot: EffectiveCapabilitySnapshot,
  signal: AbortSignal,
): Promise<EffectiveCapabilityBinding> {
  if (!nativeSessionId)
    return Promise.reject(
      new Error('A capability snapshot needs a native conversation.'),
    );
  const key = `${root}\0${bindingName(snapshot.harness, nativeSessionId)}`;
  const previousSave = pendingSaves.get(key) ?? Promise.resolve();
  const save = previousSave
    .catch(() => undefined)
    .then(() => writeSnapshot(root, nativeSessionId, snapshot, signal));
  const settled = save.then(
    () => undefined,
    () => undefined,
  );
  pendingSaves.set(key, settled);
  void settled.then(() => {
    if (pendingSaves.get(key) === settled) pendingSaves.delete(key);
  });
  return save;
}

const pendingSaves = new Map<string, Promise<void>>();

async function writeSnapshot(
  root: string,
  nativeSessionId: string,
  snapshot: EffectiveCapabilitySnapshot,
  signal: AbortSignal,
): Promise<EffectiveCapabilityBinding> {
  parseEffectiveCapabilitySnapshot(
    JSON.parse(canonicalEffectiveCapability(snapshot)),
  );
  const digest = effectiveCapabilityDigest(snapshot);
  let previous: EffectiveCapabilityBinding | undefined;
  let reset = false;
  try {
    const text = await readBounded(
      join(
        root,
        'capability-bindings',
        bindingName(snapshot.harness, nativeSessionId),
      ),
      MAX_BINDING_BYTES,
    );
    previous =
      text === undefined
        ? undefined
        : parseBinding(text, snapshot.harness, nativeSessionId);
  } catch {
    previous = undefined;
    reset = true;
  }
  const changed = previous?.digest !== digest;
  const binding: EffectiveCapabilityBinding = {
    version: 1,
    harness: snapshot.harness,
    nativeSessionId,
    digest,
    generation: previous ? previous.generation + Number(changed) : 1,
    previousDigest: previous
      ? changed
        ? previous.digest
        : previous.previousDigest
      : null,
    ...(reset || (previous?.reset === true && !changed) ? { reset: true } : {}),
  };
  await atomicJson(
    join(root, 'capability-snapshots'),
    `${digest}.json`,
    snapshot,
    signal,
  );
  await atomicJson(
    join(root, 'capability-bindings'),
    bindingName(snapshot.harness, nativeSessionId),
    binding,
    signal,
  );
  return binding;
}
