import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
  type RuntimeService,
} from '@canopy/core-runtime';
import {
  catalogMaterializationIdentity,
  catalogSha256,
  createWorkerCatalogHandlers,
  isLegacyCodexChatPluginMarketplace,
  WorkerCatalogMcpStateError,
  type WorkerCatalogHost,
  type WorkerCatalogMaterializationReader,
  type WorkerCatalogMcpServerInstall,
  type WorkerCatalogPluginInstall,
  type StoredWorkerCatalogMaterialization,
  type WorkerCatalogSkillInstall,
} from '@canopy/core-runtime/node/catalog';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  McpConfigStateError,
  SAFE_MCP_SERVER_ID_RE,
  type McpServerDiskRepository,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import {
  parseSkillLock,
  skillLockEntryString,
  type SkillLockRead,
} from '@canopy/core-runtime/node/catalog/skill-lock-read';
import { getSkillSourceDirectoryName } from '@canopy/core-runtime/node/catalog/skill-source-directory';
import {
  ExecutionSecretGrants,
  ExecutionSecretStageError,
  storedSecretRef,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  isPathInside,
  withContainedFile,
} from '@canopy/core-runtime/node/path-safety';
import { createDaemonExecutionSecretReader } from '@canopy/core-runtime/node/vault';
import {
  catalogMaterializationSecretBindings,
  mcpServerEntryId,
  WORKER_CATALOG_GRANTS,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CatalogMaterializationMcpServerDescriptor,
  type CatalogPluginsCache,
  type WorkerCatalogMaterialization,
} from '@canopy/protocol/canopy-core';
import {
  accountMcpAccountName,
  isAccountMcpConnectionEnabled,
  type AccountMcpConnection,
  type McpServerConfigData,
  type McpServerData,
  type McpServerDefinitionData,
  type McpServerIndexEntry,
} from '@canopy/protocol/mcp-servers';
import type { PluginCopyProvenance } from '@canopy/protocol/plugins';
import { BUILT_IN_SKILL_SOURCE_ID } from '@canopy/protocol/skills';

/*
 * CAN-9911: `worker.catalog.materialize`, `worker.catalog.materialization.get`
 * and `worker.catalog.materialization.release` on `core-daemon` as SOLE owner.
 *
 * All materialized records, running attempts and secret-bearing pinned bundles
 * live exclusively in this daemon's memory. Device MCP server secrets are
 * redeemed strictly in-process through a dedicated `ExecutionSecretGrants`
 * backed by `createDaemonExecutionSecretReader({ mcpServers })` after the
 * daemon independently verifies every secret-bearing MCP descriptor against
 * `McpServerDiskRepository`. No raw secret or host path ever crosses the wire.
 */

export const WORKER_CATALOG_OWNER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [WORKER_CATALOG_GRANTS.read, WORKER_CATALOG_GRANTS.write];

const LEGACY_ACCOUNT_MCP_REF_PREFIX = 'account:';
const CUSTOM_ACCOUNT_MCP_SERVER_PREFIX = 'custom:';
const FACET_KEYS = ['claude', 'codex', 'codexCompatibility'] as const;

type SecretValueInput =
  | string
  | { readonly kind: 'stored-secret'; readonly ref: string };

/** Fresh account list reads, memoized per bound account id. */
type AccountListMemo = Map<
  string,
  Promise<readonly AccountMcpConnection[] | null>
>;

interface DescribedDaemonMcpServer {
  readonly descriptor: CatalogMaterializationMcpServerDescriptor;
  readonly pinned: Readonly<Record<string, unknown>>;
  readonly unusableReason?: string;
}

export class DaemonAccountMcpConnectionsUnavailableError extends Error {
  constructor(message = 'Account MCP connections could not be read.') {
    super(message);
    this.name = 'DaemonAccountMcpConnectionsUnavailableError';
  }
}

export type DaemonCatalogCloudAccountState =
  | { readonly kind: 'ok'; readonly accountId: string }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'unavailable' };

export interface DaemonCatalogMaterializationOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandId?: string;
  readonly bundledSkillsDir: () => string | undefined;
  readonly readPreferences?: () => Promise<{
    readonly codexCompatDisabledPlugins?: readonly string[];
  }>;
  readonly mcpServerRepository: McpServerDiskRepository;
  /**
   * Reads the daemon's current cloud account custody state so account-bound
   * materializations stay pinned to one account across cache lookup, joining,
   * `get`, `release`, and bundle publication.
   */
  readonly readCloudAccount?: () => Promise<DaemonCatalogCloudAccountState>;
  /**
   * Lists the cloud account's MCP connections for account-bound descriptors
   * (zero secrets). Returns `[]` when signed out / unattached with no bound
   * account, and `null` when cloud account connections are unavailable so
   * lookup fails closed as retryable `unavailable`.
   */
  readonly listAccountMcpConnections?: (
    signal: AbortSignal,
    expectedCloudAccountId?: string,
    /** Materialization always asks for a fresh list, never the 60 s cache. */
    options?: { readonly fresh?: boolean },
  ) => Promise<readonly AccountMcpConnection[] | null>;
  /** Optional test seams; production uses Node filesystem I/O. */
  readonly realpath?: (target: string) => Promise<string>;
  readonly realpathSync?: (target: string) => string;
  /** Reads `target` held open inside `root` (no symlink escape). */
  readonly readSkillFile?: (target: string, root: string) => Promise<Buffer>;
  readonly skillExists?: (target: string) => boolean;
  readonly maxRecords?: number;
  readonly grants?: {
    readonly ttlMs?: number;
    readonly maxGrants?: number;
    readonly now?: () => number;
  };
}

/** Daemon-internal bundle reader: an account-owned bundle resolves only under its own account. */
export interface DaemonCatalogMaterializationReader extends WorkerCatalogMaterializationReader {
  resolve(
    materializationId: string,
    expectedCloudAccountId?: string,
  ): ReturnType<WorkerCatalogMaterializationReader['resolve']>;
}

export interface DaemonCatalogMaterialization {
  readonly module: RuntimeModule;
  /** Daemon-internal bundle reader for future CAN-4115 worker session launch. Never exposed on the wire. */
  readonly reader: DaemonCatalogMaterializationReader;
  readonly revokeAllGrants: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredSecretValue(
  value: unknown,
): value is { readonly kind: 'stored-secret'; readonly ref: string } {
  return (
    isRecord(value) &&
    value.kind === 'stored-secret' &&
    typeof value.ref === 'string'
  );
}

function builtinSkillSourceIds(brand: string | undefined): ReadonlySet<string> {
  return new Set([
    BUILT_IN_SKILL_SOURCE_ID,
    'builtin',
    'builtin/app',
    ...(brand ? [`builtin:${brand}`, `builtin/${brand}`] : []),
  ]);
}

function skillLockKey(sourceId: string, skillName: string): string {
  return `${sourceId}/${skillName}`;
}

type CachedMarketplace = CatalogPluginsCache['marketplaces'][number];
type CachedPlugin = CachedMarketplace['plugins'][number];

interface ParsedFacet {
  readonly version?: string;
  readonly cachedAt?: string;
  readonly externalSource?: unknown;
  readonly externalSourceUrl?: string;
  readonly sourcePath: string;
  readonly installLocation: string;
  readonly cachePath?: string;
  readonly provenance?: PluginCopyProvenance;
}

const GIT_CONFIG_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  b: '\b',
  '\\': '\\',
  '"': '"',
};

function normalizePluginSource(source: string): string {
  if (!/^(?:https:\/\/|git@|ssh:\/\/git@)/.test(source)) return source;
  const github =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([a-z\d](?:[a-z\d-]*[a-z\d])?\/[\w.-]+)\/*$/i.exec(
      source,
    );
  const repository = github?.[1]?.replace(/\.git$/i, '');
  if (!repository || ['', '.', '..'].includes(repository.split('/')[1] ?? '')) {
    return source;
  }
  return `https://github.com/${repository.toLowerCase()}`;
}

function matchPluginSources(
  recorded: string,
  advertised: string,
  sourceIdentityComplete: boolean,
): 'exact' | 'alias' | 'different' {
  if (
    sourceIdentityComplete !== true &&
    !/^file:/i.test(recorded) &&
    !/^[a-z]:[\\/]/i.test(recorded) &&
    recorded.includes(':')
  ) {
    return 'different';
  }
  if (recorded === advertised) return 'exact';
  return normalizePluginSource(recorded) === normalizePluginSource(advertised)
    ? 'alias'
    : 'different';
}

function headReference(head: string): string | undefined {
  const ref = /^ref: (refs\/.+)$/.exec(head)?.[1];
  return ref &&
    !/[\\\0]/.test(ref) &&
    !ref.split('/').some((part) => part === '..' || part === '.' || !part)
    ? ref
    : undefined;
}

function gitConfigValue(text: string, start: number): string | undefined {
  let value = '';
  let trimTo: number | undefined;
  let quoted = false;
  let comment = false;
  for (let at = start; ; at++) {
    if (text[at] === '\r' && text[at + 1] === '\n') at++;
    const char = text[at];
    if (char === undefined || char === '\n') {
      if (quoted) return undefined;
      return trimTo === undefined ? value : value.slice(0, trimTo);
    }
    if (comment) continue;
    if (!quoted && /\s/.test(char)) {
      trimTo ??= value.length;
      if (value) value += char;
      continue;
    }
    if (!quoted && (char === '#' || char === ';')) {
      comment = true;
      continue;
    }
    trimTo = undefined;
    if (char === '\\') {
      if (text[at + 1] === '\r' && text[at + 2] === '\n') at++;
      const escaped = text[++at];
      if (escaped === '\n') continue;
      const decoded =
        escaped === undefined ? undefined : GIT_CONFIG_ESCAPES[escaped];
      if (decoded === undefined) return undefined;
      value += decoded;
    } else if (char === '"') {
      quoted = !quoted;
    } else {
      value += char;
    }
  }
}

function usesReftable(config: string): boolean {
  for (const key of config.matchAll(
    /^[ \t]*(?:\[[^\]\n]*\][ \t]*)?([a-z][a-z\d-]*)[ \t]*=/gim,
  )) {
    if (
      key[1]?.toLowerCase() === 'refstorage' &&
      gitConfigValue(config, key.index + key[0].length)?.toLowerCase() ===
        'reftable'
    ) {
      return true;
    }
  }
  return false;
}

function copyHead(
  root: string,
  readText: (filePath: string) => string | null,
): string | undefined {
  try {
    const git = join(root, '.git');
    const head = readText(join(git, 'HEAD'))?.trim() ?? '';
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(head)) return head;
    const ref = headReference(head);
    if (!ref) return undefined;
    return (
      readText(join(git, ref))?.trim() ??
      readText(join(git, 'packed-refs'))
        ?.split(/\r?\n/)
        .find((line) => line.endsWith(` ${ref}`))
        ?.split(' ')[0]
    );
  } catch {
    return undefined;
  }
}

function hasOpaqueGitLayout(
  root: string,
  readText: (filePath: string) => string | null,
): boolean {
  const git = join(root, '.git');
  return (
    /^gitdir: /m.test(readText(git) ?? '') ||
    usesReftable(readText(join(git, 'config')) ?? '')
  );
}

/** Exact parity with `@canopy/execution-engine/node/plugins/plugin-copy`'s `isUsablePluginCopyAsync`. */
async function isUsablePluginCopyAsync(
  cachePath: string,
  provenance: PluginCopyProvenance | undefined,
): Promise<boolean> {
  if (!provenance?.commit) return true;
  const files = new Map<string, string | null>();
  const readText = async (file: string): Promise<string | null> => {
    try {
      const text = await readFile(file, 'utf8');
      files.set(file, text);
      return text;
    } catch {
      files.set(file, null);
      return null;
    }
  };
  const git = join(cachePath, '.git');
  const [head] = await Promise.all([
    readText(join(git, 'HEAD')),
    provenance.manifestRequired !== false
      ? readText(join(cachePath, '.claude-plugin', 'plugin.json'))
      : Promise.resolve(null),
  ]);
  const ref = headReference(head?.trim() ?? '');
  if (ref && (await readText(join(git, ref))) === null) {
    await readText(join(git, 'packed-refs'));
  }
  const lookup = (file: string): string | null => files.get(file) ?? null;
  if (!copyHead(cachePath, lookup)) {
    await Promise.all([readText(git), readText(join(git, 'config'))]);
  }
  try {
    if (provenance.manifestRequired !== false) {
      const manifest: unknown = JSON.parse(
        lookup(join(cachePath, '.claude-plugin', 'plugin.json')) ?? '',
      );
      if (!isRecord(manifest)) return false;
    }
    const resolvedHead = copyHead(cachePath, lookup);
    return resolvedHead
      ? resolvedHead.toLowerCase() === provenance.commit.toLowerCase()
      : hasOpaqueGitLayout(cachePath, lookup);
  } catch {
    return false;
  }
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function provenanceOf(
  record: Record<string, unknown>,
): PluginCopyProvenance | undefined {
  const raw = record.provenance;
  if (
    !isRecord(raw) ||
    typeof raw.sourceUrl !== 'string' ||
    typeof raw.installedAt !== 'string'
  ) {
    return undefined;
  }
  return {
    sourceUrl: raw.sourceUrl,
    installedAt: raw.installedAt,
    ...(typeof raw.sourceIdentityComplete === 'boolean'
      ? { sourceIdentityComplete: raw.sourceIdentityComplete }
      : {}),
    ...(typeof raw.commit === 'string' ? { commit: raw.commit } : {}),
    ...(typeof raw.manifestRequired === 'boolean'
      ? { manifestRequired: raw.manifestRequired }
      : {}),
    ...(typeof raw.marketplaceEntryName === 'string'
      ? { marketplaceEntryName: raw.marketplaceEntryName }
      : {}),
    ...(typeof raw.installedName === 'string'
      ? { installedName: raw.installedName }
      : {}),
    ...(typeof raw.reinstalled === 'boolean'
      ? { reinstalled: raw.reinstalled }
      : {}),
    ...(typeof raw.remoteSourceRestricted === 'boolean'
      ? { remoteSourceRestricted: raw.remoteSourceRestricted }
      : {}),
  };
}

function parseFacetRecord(raw: unknown): ParsedFacet | null {
  if (!isRecord(raw)) return null;
  const externalSource = raw.externalSource;
  const externalSourceUrl =
    isRecord(externalSource) && typeof externalSource.url === 'string'
      ? externalSource.url
      : undefined;
  const version = optionalString(raw, 'version');
  const cachedAt = optionalString(raw, 'cachedAt');
  const cachePath = optionalString(raw, 'cachePath');
  const provenance = provenanceOf(raw);
  return {
    ...(version !== undefined ? { version } : {}),
    ...(cachedAt !== undefined ? { cachedAt } : {}),
    ...(externalSource !== undefined ? { externalSource } : {}),
    ...(externalSourceUrl !== undefined ? { externalSourceUrl } : {}),
    sourcePath: typeof raw.sourcePath === 'string' ? raw.sourcePath : '',
    installLocation:
      typeof raw.installLocation === 'string' ? raw.installLocation : '',
    ...(cachePath !== undefined ? { cachePath } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
  };
}

function parsePluginFacets(
  plugin: CachedPlugin,
  marketplace: CachedMarketplace,
): Partial<Record<(typeof FACET_KEYS)[number], ParsedFacet>> {
  if (isRecord(plugin.facets)) {
    const out: Partial<Record<(typeof FACET_KEYS)[number], ParsedFacet>> = {};
    for (const key of FACET_KEYS) {
      const parsed = parseFacetRecord(plugin.facets[key]);
      if (parsed) out[key] = parsed;
    }
    return out;
  }
  const cachePath = optionalString(plugin, 'cachePath');
  const externalSource = plugin.externalSource;
  const externalSourceUrl =
    isRecord(externalSource) && typeof externalSource.url === 'string'
      ? externalSource.url
      : undefined;
  const marketplaceInstallLocation =
    typeof marketplace.installLocation === 'string'
      ? marketplace.installLocation
      : '';
  const legacyInstallLocation =
    cachePath ??
    (plugin.sourcePath && !externalSource && marketplaceInstallLocation
      ? resolve(marketplaceInstallLocation, plugin.sourcePath)
      : '');
  const version = optionalString(plugin, 'version');
  const cachedAt = optionalString(plugin, 'cachedAt');
  const provenance = provenanceOf(plugin);
  return {
    claude: {
      ...(version !== undefined ? { version } : {}),
      ...(cachedAt !== undefined ? { cachedAt } : {}),
      ...(externalSource !== undefined ? { externalSource } : {}),
      ...(externalSourceUrl !== undefined ? { externalSourceUrl } : {}),
      sourcePath: plugin.sourcePath,
      installLocation: legacyInstallLocation,
      ...(cachePath !== undefined ? { cachePath } : {}),
      ...(provenance !== undefined ? { provenance } : {}),
    },
  };
}

function pluginCatalogRevision(
  plugin: CachedPlugin,
  marketplace: CachedMarketplace,
): string {
  const rawFacets = isRecord(plugin.facets) ? plugin.facets : {};
  const lastUpdated = optionalString(marketplace, 'lastUpdated') ?? null;
  const version = optionalString(plugin, 'version') ?? null;
  return catalogSha256({
    marketplaceId: marketplace.id,
    pluginName: plugin.name,
    version,
    marketplaceUpdated: lastUpdated,
    facets: Object.fromEntries(
      FACET_KEYS.map((key) => {
        const facet = parseFacetRecord(rawFacets[key]);
        return [
          key,
          facet
            ? {
                version: facet.version ?? null,
                cachedAt: facet.cachedAt ?? null,
                external: facet.externalSource ?? null,
                sourcePath: facet.sourcePath,
                installLocation: facet.installLocation,
                cachePath: facet.cachePath ?? null,
              }
            : null,
        ];
      }),
    ),
  });
}

function findCatalogPluginMatch(
  marketplaces: readonly CachedMarketplace[],
  marketplaceId: string,
  pluginName: string,
): {
  readonly plugin: CachedPlugin;
  readonly marketplace: CachedMarketplace;
} | null {
  const sources = marketplaces.filter((m) => m.id === marketplaceId);
  if (sources.length !== 1) return null;
  const marketplace = sources[0];
  if (!marketplace) return null;
  const lower = pluginName.toLowerCase();
  const candidates = marketplace.plugins.filter(
    (plugin) => plugin.name.toLowerCase() === lower,
  );
  const exact = candidates.filter((plugin) => plugin.name === pluginName);
  const matches = exact.length > 0 ? exact : candidates;
  const plugin = matches[0];
  if (!plugin || matches.length !== 1 || plugin.marketplaceId !== marketplaceId)
    return null;
  return { plugin, marketplace };
}

async function canKeepBoundPluginCopy(
  facet: ParsedFacet,
  cachePath: string,
): Promise<boolean> {
  if (await isUsablePluginCopyAsync(cachePath, facet.provenance)) return true;
  if (
    facet.provenance &&
    facet.externalSourceUrl &&
    matchPluginSources(
      facet.provenance.sourceUrl,
      facet.externalSourceUrl,
      facet.provenance.sourceIdentityComplete === true,
    ) === 'different'
  ) {
    return true;
  }
  return false;
}

async function resolveFacetPathReadOnly(
  facet: ParsedFacet,
  marketplace: CachedMarketplace,
): Promise<string | null> {
  if (
    facet.cachePath &&
    existsSync(facet.cachePath) &&
    (await canKeepBoundPluginCopy(facet, facet.cachePath))
  ) {
    return facet.cachePath;
  }
  if (
    !facet.externalSourceUrl &&
    facet.installLocation &&
    existsSync(facet.installLocation) &&
    (await isUsablePluginCopyAsync(facet.installLocation, facet.provenance))
  ) {
    return facet.installLocation;
  }
  if (facet.sourcePath) {
    const marketplaceInstallLocation =
      typeof marketplace.installLocation === 'string'
        ? marketplace.installLocation
        : '';
    if (!isAbsolute(facet.sourcePath) && !marketplaceInstallLocation) {
      return null;
    }
    const resolved = isAbsolute(facet.sourcePath)
      ? resolve(facet.sourcePath)
      : resolve(marketplaceInstallLocation, facet.sourcePath);
    if (
      !isAbsolute(facet.sourcePath) &&
      !isPathInside(marketplaceInstallLocation, resolved)
    ) {
      return null;
    }
    if (
      existsSync(resolved) &&
      (await isUsablePluginCopyAsync(resolved, facet.provenance))
    ) {
      return resolved;
    }
  }
  return null;
}

async function resolvePluginRootReadOnly(
  plugin: CachedPlugin,
  marketplace: CachedMarketplace,
  provider: 'claude' | 'codex',
): Promise<string | null> {
  const facets = parsePluginFacets(plugin, marketplace);
  const facet = facets[provider];
  if (!facet) return null;
  return resolveFacetPathReadOnly(facet, marketplace);
}

async function computeSkillCatalogRevision(
  ref: { readonly sourceId: string; readonly skillName: string },
  skillMdPath: string,
  lock: SkillLockRead,
  readSkillFile: (target: string) => Promise<Buffer>,
): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await readSkillFile(skillMdPath);
  } catch {
    return null;
  }
  let lockPart:
    | 'unreadable'
    | {
        readonly skillFolderHash: string | null;
        readonly skillPath: string | null;
        readonly updatedAt: string | null;
      }
    | null = 'unreadable';
  if (lock.state === 'current') {
    const entry = lock.entries.get(skillLockKey(ref.sourceId, ref.skillName));
    lockPart =
      entry === undefined
        ? null
        : {
            skillFolderHash: skillLockEntryString(entry, 'skillFolderHash'),
            skillPath: skillLockEntryString(entry, 'skillPath'),
            updatedAt: skillLockEntryString(entry, 'updatedAt'),
          };
  }
  return catalogSha256({
    version: 1,
    sourceId: ref.sourceId,
    skillName: ref.skillName,
    lock: lockPart,
    skillMdSha256: createHash('sha256').update(bytes).digest('hex'),
  });
}

function legacyAccountMcpConnectionId(serverId: string): string | undefined {
  return serverId.startsWith(LEGACY_ACCOUNT_MCP_REF_PREFIX)
    ? serverId.slice(LEGACY_ACCOUNT_MCP_REF_PREFIX.length)
    : undefined;
}

function isCustomAccountMcpServerKey(serverId: string): boolean {
  return serverId.startsWith(CUSTOM_ACCOUNT_MCP_SERVER_PREFIX);
}

function accountMcpConnectionForRef(
  ref: { readonly serverId: string; readonly configId: string },
  connections: readonly AccountMcpConnection[],
): AccountMcpConnection | undefined {
  const legacyId = legacyAccountMcpConnectionId(ref.serverId);
  if (legacyId !== undefined) {
    return connections.find(
      (connection) =>
        connection.id === legacyId && connection.configId === ref.configId,
    );
  }
  const kind = isCustomAccountMcpServerKey(ref.serverId) ? 'CUSTOM' : 'CURATED';
  return connections.find(
    (connection) =>
      connection.kind === kind &&
      connection.serverKey === ref.serverId &&
      connection.configId === ref.configId,
  );
}

function accountMcpIndexEntry(
  connection: AccountMcpConnection,
): McpServerIndexEntry {
  return {
    id: connection.serverKey,
    scope: 'account',
    authHandler: 'account',
    accountConnectionId: connection.id,
    accountConnection: connection,
    ...(connection.kind === 'CURATED'
      ? { curatedKey: connection.serverKey }
      : {}),
    name: connection.displayName,
    description: '',
    type: 'http',
    updatedAt: '',
    configs: [
      {
        id: connection.configId,
        name: accountMcpAccountName(connection),
        enabled: true,
      },
    ],
  };
}

function accountMcpConnectionUnusableReason(
  connection: Pick<AccountMcpConnection, 'status' | 'enabled'>,
): string | null {
  if (!isAccountMcpConnectionEnabled(connection))
    return 'Account MCP connection is turned off.';
  if (connection.status !== 'CONNECTED')
    return `Account MCP connection is ${connection.status}.`;
  return null;
}

/**
 * Must match the desktop resolver's `mcpServerConfigRevision`
 * (`apps/desktop-app/src/main/mcp/mcp-materialization.ts`).
 */
function mcpServerConfigRevision(input: {
  readonly binding: 'device' | 'account';
  readonly index: Readonly<Record<string, unknown>>;
  readonly server: Readonly<Record<string, unknown>> | null;
  readonly connection?: Readonly<Record<string, unknown>>;
}): string {
  return catalogSha256({
    version: 1,
    binding: input.binding,
    index: input.index,
    server: input.server,
    ...(input.connection !== undefined ? { connection: input.connection } : {}),
  });
}

/** What a saved account row's revision pins of its cloud connection. */
function savedAccountConnectionRevision(
  connection: Pick<AccountMcpConnection, 'id' | 'routeId' | 'enabledTools'>,
): Readonly<Record<string, unknown>> {
  return {
    id: connection.id,
    routeId: connection.routeId,
    enabledTools: connection.enabledTools,
  };
}

function mapRecord<A, B>(
  record: Readonly<Record<string, A>> | undefined,
  map: (key: string, value: A) => B,
): Record<string, B> | undefined {
  if (record === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(key, value)]),
  );
}

function toStoredSecretInput(
  serverId: string,
  slot: string,
  value: string,
): SecretValueInput {
  if (value.length === 0) return '';
  return {
    kind: 'stored-secret',
    ref: storedSecretRef('mcp.server', serverId, slot),
  };
}

/**
 * Exact parity with Electron main's `projectMcpServerData` (CAN-4411 F4 / CAN-4125):
 * preserves every definition and config field verbatim, replacing non-empty
 * secret fields with `{ kind: 'stored-secret', ref }` so `configRevision`
 * hashes match main's resolver byte-for-byte.
 */
function projectMcpServerForMaterialization(server: McpServerData): {
  readonly definition: McpServerDefinitionData<SecretValueInput>;
  readonly configs: readonly McpServerConfigData<SecretValueInput>[];
} {
  const id = server.definition.id;
  const project = (slot: string, value: string): SecretValueInput =>
    toStoredSecretInput(id, slot, value);
  const { definition } = server;
  const headers = mapRecord(definition.headers, (name, value) =>
    project(`definition/headers/${name}`, value),
  );
  const projectedDefinition: McpServerDefinitionData<SecretValueInput> = {
    ...definition,
    ...(headers !== undefined ? { headers } : {}),
    ...(definition.oauth !== undefined
      ? {
          oauth: {
            ...definition.oauth,
            ...(definition.oauth.clientSecret !== undefined
              ? {
                  clientSecret: project(
                    MCP_OAUTH_CLIENT_SECRET_SLOT,
                    definition.oauth.clientSecret,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
  return {
    definition: projectedDefinition,
    configs: server.configs.map((config) => ({
      ...config,
      envVars:
        mapRecord(config.envVars, (key, value) =>
          project(`config/${config.id}/envVars/${key}`, value),
        ) ?? {},
      extraHeaders:
        mapRecord(config.extraHeaders, (name, value) =>
          project(`config/${config.id}/extraHeaders/${name}`, value),
        ) ?? {},
      ...(config.authToken !== undefined
        ? {
            authToken: project(
              `config/${config.id}/authToken`,
              config.authToken,
            ),
          }
        : {}),
    })),
  };
}

function mapStoredSecrets(
  value: unknown,
  map: (ref: string) => unknown,
  pathSegments: readonly string[] = [],
): unknown {
  if (isStoredSecretValue(value)) {
    return pathSegments.join('/') === MCP_OAUTH_CLIENT_SECRET_SLOT
      ? value
      : map(value.ref);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      mapStoredSecrets(item, map, [...pathSegments, String(index)]),
    );
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      mapStoredSecrets(item, map, [...pathSegments, key]),
    ]),
  );
}

function pinMcpServerSecrets(
  pinned: Readonly<Record<string, unknown>>,
  values: ReadonlyMap<string, string>,
): Readonly<Record<string, unknown>> {
  return {
    ...pinned,
    server: mapStoredSecrets(pinned.server, (ref) => {
      const value = values.get(ref);
      if (value === undefined) {
        throw new Error('An MCP server secret was not redeemed.');
      }
      return value;
    }),
  };
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function invalidStateError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'worker.catalog.invalidState',
    message,
    retry: { kind: 'never' },
  });
}

function damagedMcpStateError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.catalog.invalidState',
    message:
      'An MCP server file is damaged, so this materialization was refused.',
    retry: { kind: 'never' },
  });
}

/**
 * Retryable `unavailable`. `materialize` is keyed (`same_idempotency_key`);
 * `materialization.get` and `.release` are inherent and only accept
 * `same_request`.
 */
function unavailableError(
  message: string,
  retry: 'same_request' | 'same_idempotency_key' = 'same_idempotency_key',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: retry },
  });
}

function grantStageFailureError(error: unknown): CanopyOperationError {
  if (error instanceof ExecutionSecretStageError) {
    if (error.code === 'capacity') {
      return new CanopyOperationError({
        kind: 'resource_exhausted',
        message: error.message,
        retry: { kind: 'same_idempotency_key' },
      });
    }
    return invalidStateError(error.message);
  }
  return unavailableError('Execution secrets cannot be staged right now.');
}

/**
 * Composes the daemon's single `worker.catalog` module (`materialize`,
 * `materialization.get`, `materialization.release`), its read-only host over
 * the data root, and its in-process `ExecutionSecretGrants`.
 */
export function createDaemonCatalogMaterialization(
  options: DaemonCatalogMaterializationOptions,
): DaemonCatalogMaterialization {
  const realpathAsync =
    options.realpath ?? ((target: string): Promise<string> => realpath(target));
  const realpathSyncFn =
    options.realpathSync ?? ((target: string): string => realpathSync(target));
  const readSkillFileFn =
    options.readSkillFile ??
    ((target: string, root: string): Promise<Buffer> =>
      withContainedFile(root, target, (handle) => handle.readFile()));
  const skillExistsFn =
    options.skillExists ?? ((target: string): boolean => existsSync(target));
  const builtinIds = builtinSkillSourceIds(options.brandId);
  const skillsRootDir = join(options.dataRoot, 'skills');
  const skillsLockPath = join(options.dataRoot, 'skills-lock.json');

  const cachedMarketplaces = async (): Promise<
    readonly CachedMarketplace[]
  > => {
    const read = await readDaemonPluginsCache(options.dataRoot);
    if (read.state === 'absent') return [];
    if (read.state !== 'valid') {
      throw new Error('The plugin catalog cache is unreadable.');
    }
    const base = read.cache.marketplaces.filter(
      (marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace),
    );
    if (!options.readPreferences) return base;
    const preferences = await options.readPreferences();
    const disabled = new Set(preferences.codexCompatDisabledPlugins ?? []);
    return base.map((marketplace) => ({
      ...marketplace,
      plugins: marketplace.plugins.map((plugin) => ({
        ...plugin,
        codexCompatDisabled: disabled.has(
          `${marketplace.id}/${plugin.name.toLowerCase()}`,
        ),
      })),
    }));
  };

  const readSkillLock = async (): Promise<SkillLockRead> => {
    let text: string;
    try {
      text = await readFile(skillsLockPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return parseSkillLock(null);
      return { state: 'not-current' };
    }
    return parseSkillLock(text);
  };

  const resolveSkillDirectory = (ref: {
    readonly sourceId: string;
    readonly skillName: string;
  }): { readonly root: string; readonly dir: string } | null => {
    const isBuiltin = builtinIds.has(ref.sourceId);
    const rootRaw = isBuiltin ? options.bundledSkillsDir() : skillsRootDir;
    if (!rootRaw) return null;
    const root = resolve(rootRaw);
    const dir = resolve(
      isBuiltin
        ? join(root, ref.skillName)
        : join(
            root,
            getSkillSourceDirectoryName(ref.sourceId, options.os),
            ref.skillName,
          ),
    );
    if (dir === root || !isPathInside(root, dir)) return null;
    return { root, dir };
  };

  const canonicalSkillDirectory = (ref: {
    readonly sourceId: string;
    readonly skillName: string;
  }): string | null => {
    const located = resolveSkillDirectory(ref);
    if (!located) return null;
    if (!skillExistsFn(join(located.dir, 'SKILL.md'))) return null;
    try {
      const canonicalRoot = realpathSyncFn(located.root);
      const canonicalDir = realpathSyncFn(located.dir);
      if (
        canonicalDir === canonicalRoot ||
        !isPathInside(canonicalRoot, canonicalDir)
      ) {
        return null;
      }
      return canonicalDir;
    } catch {
      return null;
    }
  };

  /**
   * One fresh cloud list (past the 60 s cache) per memo: an attempt, or one
   * revalidation, judges every account server against the same snapshot.
   */
  const freshAccountList = (
    signal: AbortSignal,
    expectedCloudAccountId: string | undefined,
    lists: AccountListMemo | undefined,
  ): Promise<readonly AccountMcpConnection[] | null> => {
    const listConnections = options.listAccountMcpConnections;
    if (!listConnections) return Promise.resolve(null);
    const key = expectedCloudAccountId ?? '';
    const memoized = lists?.get(key);
    if (memoized) return memoized;
    const read = listConnections(signal, expectedCloudAccountId, {
      fresh: true,
    });
    lists?.set(key, read);
    return read;
  };

  const describeAccountMcp = async (
    ref: { readonly serverId: string; readonly configId: string },
    signal: AbortSignal,
    expectedCloudAccountId?: string,
    lists?: AccountListMemo,
  ): Promise<DescribedDaemonMcpServer | null> => {
    const connections = await freshAccountList(
      signal,
      expectedCloudAccountId,
      lists,
    );
    if (connections === null) {
      throw new DaemonAccountMcpConnectionsUnavailableError();
    }
    const connection = accountMcpConnectionForRef(ref, connections);
    if (connection === undefined) return null;
    const entry = accountMcpIndexEntry(connection);
    const index: Record<string, unknown> = {
      ...entry,
      configs: entry.configs.filter((config) => config.id === ref.configId),
    };
    const unusableReason = accountMcpConnectionUnusableReason(connection);
    return {
      descriptor: {
        kind: 'mcp_server',
        entryId: mcpServerEntryId(ref),
        serverId: ref.serverId,
        configId: ref.configId,
        transport: 'http',
        binding: 'account',
        configRevision: mcpServerConfigRevision({
          binding: 'account',
          index,
          server: null,
        }),
        secretRefs: [],
      },
      pinned: { binding: 'account', index, server: null },
      ...(unusableReason === null ? {} : { unusableReason }),
    };
  };

  /**
   * A saved `scope: 'account'` index row (CAN-9911): the revision hashes the
   * persisted row, its selected config and the connection's id, route and
   * tool allowlist, exactly as the desktop resolver does
   * (`mcp-materialization.ts`), while the pinned connection is resolved
   * independently under the bound cloud account — by its saved
   * `accountConnectionId` when present — and must exist and be usable.
   * Disk state alone never authorizes an account server.
   */
  const describeSavedAccountMcp = async (
    ref: { readonly serverId: string; readonly configId: string },
    entry: McpServerIndexEntry,
    signal: AbortSignal,
    expectedCloudAccountId?: string,
    lists?: AccountListMemo,
  ): Promise<DescribedDaemonMcpServer | null> => {
    const summary = entry.configs.find((config) => config.id === ref.configId);
    if (summary === undefined) return null;
    const connections = await freshAccountList(
      signal,
      expectedCloudAccountId,
      lists,
    );
    if (connections === null) {
      throw new DaemonAccountMcpConnectionsUnavailableError();
    }
    const savedConnectionId =
      typeof entry.accountConnectionId === 'string' &&
      entry.accountConnectionId.length > 0
        ? entry.accountConnectionId
        : undefined;
    // A saved connection id names the connection exactly. A promoted device
    // server keeps its local config id while its cloud connection uses
    // `default`, so the saved config never has to equal the cloud's.
    const connection =
      savedConnectionId !== undefined
        ? connections.find((candidate) => candidate.id === savedConnectionId)
        : accountMcpConnectionForRef(ref, connections);
    if (connection === undefined) return null;
    const index: Record<string, unknown> = { ...entry, configs: [summary] };
    const unusableReason = accountMcpConnectionUnusableReason(connection);
    return {
      descriptor: {
        kind: 'mcp_server',
        entryId: mcpServerEntryId(ref),
        serverId: ref.serverId,
        configId: ref.configId,
        transport: entry.type === 'command' ? 'stdio' : 'http',
        binding: 'account',
        // The route and tool allowlist are hashed too, so a changed one
        // never replays a cached record.
        configRevision: mcpServerConfigRevision({
          binding: 'account',
          index,
          server: null,
          connection: savedAccountConnectionRevision(connection),
        }),
        secretRefs: [],
      },
      pinned: { binding: 'account', index, server: null },
      ...(unusableReason === null ? {} : { unusableReason }),
    };
  };

  const describeMcpServer = async (
    ref: { readonly serverId: string; readonly configId: string },
    expectedBinding: 'device' | 'account',
    signal: AbortSignal,
    expectedCloudAccountId?: string,
    lists?: AccountListMemo,
  ): Promise<DescribedDaemonMcpServer | null> => {
    if (expectedBinding === 'account') {
      if (
        legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
        isCustomAccountMcpServerKey(ref.serverId)
      ) {
        return describeAccountMcp(ref, signal, expectedCloudAccountId, lists);
      }
      const indexDocument =
        await options.mcpServerRepository.readIndexForMutation();
      const entry = indexDocument?.servers.find(
        (candidate) => candidate.id === ref.serverId,
      );
      // No saved row: described from the bound cloud account list, exactly
      // as the desktop resolver does.
      if (entry === undefined) {
        return describeAccountMcp(ref, signal, expectedCloudAccountId, lists);
      }
      // A saved device row is never an account binding.
      if (entry.scope !== 'account') return null;
      return describeSavedAccountMcp(
        ref,
        entry,
        signal,
        expectedCloudAccountId,
        lists,
      );
    }
    if (
      legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
      isCustomAccountMcpServerKey(ref.serverId)
    ) {
      return null;
    }
    const indexDocument =
      await options.mcpServerRepository.readIndexForMutation();
    const entry = indexDocument?.servers.find(
      (candidate) => candidate.id === ref.serverId,
    );
    // A deleted or account-scoped row is absent for a `device`-bound lookup:
    // never fall through to the cloud account catalog when signed out.
    if (entry === undefined || entry.scope === 'account') {
      return null;
    }
    const summary = entry.configs.find((config) => config.id === ref.configId);
    if (summary === undefined) return null;
    if (!SAFE_MCP_SERVER_ID_RE.test(ref.serverId)) return null;
    const serverDocument =
      await options.mcpServerRepository.readServerForMutation(ref.serverId);
    const projected =
      serverDocument === undefined
        ? undefined
        : projectMcpServerForMaterialization(serverDocument.server);
    const config = projected?.configs.find(
      (candidate) => candidate.id === ref.configId,
    );
    if (projected === undefined || config === undefined) return null;
    const index: Record<string, unknown> = { ...entry, configs: [summary] };
    const server: Readonly<Record<string, unknown>> = {
      definition: projected.definition,
      config,
    };
    const secretRefs = new Set<string>();
    mapStoredSecrets(server, (secretRef) => secretRefs.add(secretRef));
    return {
      descriptor: {
        kind: 'mcp_server',
        entryId: mcpServerEntryId(ref),
        serverId: ref.serverId,
        configId: ref.configId,
        transport: projected.definition.type === 'command' ? 'stdio' : 'http',
        binding: 'device',
        configRevision: mcpServerConfigRevision({
          binding: 'device',
          index,
          server,
        }),
        secretRefs: [...secretRefs].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      },
      pinned: { binding: 'device', index, server },
    };
  };

  const callContextStorage = new AsyncLocalStorage<{
    readonly signal: AbortSignal;
    readonly expectedCloudAccountId?: string;
    readonly authorizePublish?: () => Promise<string | null>;
    /**
     * The current pass's fresh account list snapshot: one before secret
     * redemption, one after it (see `beginMcpRecheck`).
     */
    readonly accountLists?: AccountListMemo;
  }>();
  const fallbackSignal = new AbortController().signal;
  const host: WorkerCatalogHost = {
    lookupPlugin: async (
      marketplaceId,
      pluginName,
    ): Promise<WorkerCatalogPluginInstall | null> => {
      const resolveRoot = async (
        plugin: CachedPlugin,
        marketplace: CachedMarketplace,
        provider: 'claude' | 'codex',
      ): Promise<string | null> => {
        try {
          const resolved = await resolvePluginRootReadOnly(
            plugin,
            marketplace,
            provider,
          );
          return resolved === null ? null : await realpathAsync(resolved);
        } catch {
          return null;
        }
      };
      const found = findCatalogPluginMatch(
        await cachedMarketplaces(),
        marketplaceId,
        pluginName,
      );
      if (!found) return null;
      const { plugin, marketplace } = found;
      const providerSupport = isRecord(plugin.providerSupport)
        ? plugin.providerSupport
        : {};
      const claudeSupport = providerSupport.claude;
      const codexSupport = providerSupport.codex;
      const claude =
        claudeSupport === 'native'
          ? await resolveRoot(plugin, marketplace, 'claude')
          : null;
      let codex: WorkerCatalogPluginInstall['roots']['codex'] = null;
      if (codexSupport === 'native') {
        const codexRoot = await resolveRoot(plugin, marketplace, 'codex');
        codex = codexRoot === null ? null : { root: codexRoot, mode: 'native' };
      } else if (
        codexSupport === 'compat' &&
        plugin.codexCompatDisabled !== true
      ) {
        codex = claude === null ? null : { root: claude, mode: 'compat' };
      }
      // Root resolution and realpath must not publish stale healthy authority.
      await cachedMarketplaces();
      return {
        pluginRevision: pluginCatalogRevision(plugin, marketplace),
        roots: { claude, codex },
      };
    },
    lookupSkill: async (
      sourceId,
      skillName,
    ): Promise<WorkerCatalogSkillInstall | null> => {
      const ref = { sourceId, skillName };
      const located = resolveSkillDirectory(ref);
      if (located === null) return null;
      const canonicalDir = canonicalSkillDirectory(ref);
      if (canonicalDir === null) return null;
      let canonicalSkillMdPath: string;
      try {
        canonicalSkillMdPath = await realpathAsync(
          join(canonicalDir, 'SKILL.md'),
        );
      } catch {
        return null;
      }
      if (!isPathInside(canonicalDir, canonicalSkillMdPath)) return null;
      const skillRevision = await computeSkillCatalogRevision(
        ref,
        canonicalSkillMdPath,
        await readSkillLock(),
        (target) => readSkillFileFn(target, canonicalDir),
      );
      if (skillRevision === null) return null;
      return {
        skillRevision,
        sourceDir: located.dir,
        canonicalSourceDir: canonicalDir,
        skillMdPath: canonicalSkillMdPath,
      };
    },
    lookupMcpServer: async (
      serverId,
      configId,
      binding,
    ): Promise<WorkerCatalogMcpServerInstall | null> => {
      let described: DescribedDaemonMcpServer | null;
      try {
        const callCtx = callContextStorage.getStore();
        described = await describeMcpServer(
          { serverId, configId },
          binding,
          callCtx?.signal ?? fallbackSignal,
          callCtx?.expectedCloudAccountId,
          callCtx?.accountLists,
        );
      } catch (error) {
        if (error instanceof McpConfigStateError) {
          throw new WorkerCatalogMcpStateError(error.message);
        }
        throw error;
      }
      if (described === null || described.unusableReason !== undefined) {
        return null;
      }
      if (described.descriptor.binding !== binding) {
        return {
          configRevision: described.descriptor.configRevision,
          pin: () => {
            throw new Error('This MCP server changed its binding.');
          },
        };
      }
      const { pinned, descriptor } = described;
      return {
        configRevision: descriptor.configRevision,
        pin: (values) => pinMcpServerSecrets(pinned, values),
      };
    },
    // The post-redemption check reads one new snapshot for the whole bundle,
    // so a connection revoked while secrets were read is never published.
    beginMcpRecheck: (): void => {
      callContextStorage.getStore()?.accountLists?.clear();
    },
  };

  const secrets = new ExecutionSecretGrants({
    reader: createDaemonExecutionSecretReader({
      mcpServers: options.mcpServerRepository,
    }),
    ...options.grants,
  });

  const handlers = createWorkerCatalogHandlers({
    host,
    secrets,
    // Ready and failed records are published together with their owner, only
    // after the running attempt's own custody check passes (CAN-9911).
    authorizePublish: async () => {
      const authorize = callContextStorage.getStore()?.authorizePublish;
      return authorize ? authorize() : null;
    },
    ...(options.maxRecords !== undefined
      ? { maxRecords: options.maxRecords }
      : {}),
  });

  /** Per-id serialized record mutations: commits, releases and custody evictions. */
  const perIdQueue = new Map<string, Promise<unknown>>();
  /** Per-id in-flight materialize calls; duplicate concurrent callers join only under the same owner. */
  interface InFlightAttempt {
    readonly promise: Promise<WorkerCatalogMaterialization>;
    readonly controller: AbortController;
    readonly flag: { released: boolean };
    readonly accountId: string | null;
    waiters: number;
  }
  const inFlight = new Map<string, InFlightAttempt>();
  let stopped = false;

  /** Thrown inside an attempt that a release or shutdown overtook; never leaves the module. */
  class AttemptReleasedSignal extends Error {}

  const serialize = async <T>(
    id: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const previous = perIdQueue.get(id);
    const next = (async (): Promise<T> => {
      await previous?.catch(() => undefined);
      return run();
    })();
    perIdQueue.set(id, next);
    try {
      return await next;
    } finally {
      if (perIdQueue.get(id) === next) perIdQueue.delete(id);
    }
  };

  const cancelledError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'cancelled',
      message: 'This materialization was cancelled.',
      retry: { kind: 'never' },
    });

  const shuttingDownError = (
    retry: 'same_request' | 'same_idempotency_key',
  ): CanopyOperationError =>
    unavailableError('The background service is shutting down.', retry);

  const notFoundError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'not_found',
      code: 'worker.catalog.materialization.notFound',
      message: 'This materialization is not on this worker.',
      retry: { kind: 'never' },
    });

  const accountMismatchError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'worker.catalog.invalidState',
      message:
        "The background service's cloud account does not match the active account.",
      retry: { kind: 'never' },
    });

  const accountRequiredError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'worker.catalog.invalidState',
      message:
        'Account MCP servers need the active cloud account named on the request.',
      retry: { kind: 'never' },
    });

  const releasedResult = (
    id: string,
    fingerprint: string,
  ): WorkerCatalogMaterialization => ({
    materializationId: id,
    state: 'released',
    fingerprint,
    effectiveItems: [],
    diagnostics: [],
  });

  const requestedAccountOf = (
    context: CanopyHandlerContext,
  ): string | undefined => {
    const raw = context.metadata?.expectedCloudAccountId;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  /**
   * Whether the daemon's cloud account custody is exactly `accountId`.
   * Throws retryable `unavailable` when custody cannot be read.
   */
  const custodyIs = async (
    accountId: string,
    retry: 'same_request' | 'same_idempotency_key',
  ): Promise<boolean> => {
    if (!options.readCloudAccount) return true;
    const custody = await options.readCloudAccount();
    if (custody.kind === 'unavailable') {
      throw unavailableError(
        'Cloud account custody cannot be read right now.',
        retry,
      );
    }
    return custody.kind === 'ok' && custody.accountId === accountId;
  };

  /** A stored record is visible only to its owner; device-only records to every owner caller. */
  const visibleTo = (
    stored: StoredWorkerCatalogMaterialization,
    requestedAccountId: string | undefined,
  ): boolean => stored.owner === null || stored.owner === requestedAccountId;

  const awaitWithCallerSignal = async (
    id: string,
    entry: InFlightAttempt,
    signal: AbortSignal,
  ): Promise<WorkerCatalogMaterialization> => {
    const abandon = (): void => {
      if (entry.waiters > 0) return;
      if (inFlight.get(id) === entry) inFlight.delete(id);
      entry.flag.released = true;
      entry.controller.abort();
    };
    if (signal.aborted) {
      abandon();
      throw cancelledError();
    }
    entry.waiters += 1;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<WorkerCatalogMaterialization>(
        (resolvePromise, rejectPromise) => {
          onAbort = (): void => {
            rejectPromise(cancelledError());
          };
          signal.addEventListener('abort', onAbort, { once: true });
          entry.promise.then(resolvePromise, rejectPromise);
        },
      );
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      entry.waiters -= 1;
      if (signal.aborted) abandon();
    }
  };

  /**
   * Revalidates a cached ready account-backed record's connections against
   * the bound cloud list: usable, same binding and same revision. Throws
   * retryable `unavailable` when the list cannot be read.
   */
  const accountConnectionsStillCurrent = async (
    descriptors: readonly CatalogMaterializationMcpServerDescriptor[],
    accountId: string,
    signal: AbortSignal,
    lists: AccountListMemo,
  ): Promise<boolean> => {
    // The whole bundle is judged against one fresh snapshot, which a
    // rebuild in the same attempt reuses for its first pass.
    for (const item of descriptors) {
      if (item.binding !== 'account') continue;
      let described: DescribedDaemonMcpServer | null;
      try {
        described = await describeMcpServer(
          { serverId: item.serverId, configId: item.configId },
          'account',
          signal,
          accountId,
          lists,
        );
      } catch (error) {
        if (error instanceof McpConfigStateError) return false;
        throw unavailableError(
          'Account MCP connections cannot be read right now.',
        );
      }
      if (
        described === null ||
        described.unusableReason !== undefined ||
        described.descriptor.binding !== 'account' ||
        described.descriptor.configRevision !== item.configRevision
      ) {
        return false;
      }
    }
    return true;
  };

  /**
   * Independently verifies every secret-bearing MCP descriptor against the
   * daemon's `McpServerDiskRepository` before staging a one-use grant.
   *
   * Returns:
   * - `'stage'`: every secret-bearing descriptor is an authentic device MCP
   *   server whose stored `configRevision` and `secretRefs` match exactly.
   * - `'skip_conflict'`: at least one server is absent or has a different
   *   `configRevision` (or binding), so no grant is staged and
   *   `worker-handlers.ts` records the revision conflict cleanly.
   * Throws `invalidStateError` if a caller supplies forged/mismatched
   * `secretRefs` or attaches secrets to an account-bound descriptor, and
   * `damagedMcpStateError` on damaged MCP state.
   */
  const verifySecretDescriptors = async (
    descriptors: readonly CatalogMaterializationMcpServerDescriptor[],
    bindings: ReturnType<typeof catalogMaterializationSecretBindings>,
    signal: AbortSignal,
  ): Promise<'stage' | 'skip_conflict'> => {
    const verifiedRefs = new Set<string>();
    for (const item of descriptors) {
      if (item.binding !== 'device') {
        if (item.secretRefs.length > 0) {
          throw invalidStateError(
            'Account-bound MCP servers cannot carry device secret references.',
          );
        }
        continue;
      }
      let described: DescribedDaemonMcpServer | null;
      try {
        described = await describeMcpServer(
          { serverId: item.serverId, configId: item.configId },
          'device',
          signal,
        );
      } catch (error) {
        if (error instanceof McpConfigStateError) {
          throw damagedMcpStateError();
        }
        throw unavailableError(
          'The MCP configuration cannot be read right now.',
        );
      }
      if (
        described === null ||
        described.unusableReason !== undefined ||
        described.descriptor.binding !== 'device' ||
        described.descriptor.configRevision !== item.configRevision
      ) {
        return 'skip_conflict';
      }
      if (!sameStringList(item.secretRefs, described.descriptor.secretRefs)) {
        throw invalidStateError(
          'These MCP secret references do not match the stored server configuration.',
        );
      }
      for (const ref of described.descriptor.secretRefs) {
        verifiedRefs.add(ref);
      }
    }
    for (const binding of bindings) {
      if (
        binding.source.kind !== 'stored-secret' ||
        binding.source.family !== 'mcp.server' ||
        !verifiedRefs.has(binding.source.ref)
      ) {
        throw invalidStateError(
          'These secret bindings are not authorized for catalog materialization.',
        );
      }
    }
    return 'stage';
  };

  const service: RuntimeService = {
    name: 'worker.catalog.materialization',
    plane: 'worker',
    start: (): void => {
      stopped = false;
    },
    stop: {
      5: (): void => {
        stopped = true;
        secrets.revokeAll();
        handlers.purge();
        for (const entry of inFlight.values()) {
          entry.flag.released = true;
          entry.controller.abort();
        }
        inFlight.clear();
      },
    },
  };

  const module = defineRuntimeModule({
    name: 'worker.catalog',
    plane: 'worker',
    services: [service],
    definitions: {
      queries: WORKER_CATALOG_QUERY_DEFINITIONS,
      instructions: WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'worker.catalog.materialization.get': async (params, context) => {
          const id = params.materializationId;
          const requestedAccountId = requestedAccountOf(context);
          const stored = handlers.peek(id);
          if (!stored || !visibleTo(stored, requestedAccountId)) {
            throw notFoundError();
          }
          if (stored.owner !== null) {
            const owner = stored.owner;
            if (!(await custodyIs(owner, 'same_request'))) {
              // Custody moved: evict this exact record, fenced per id.
              await serialize(id, () => {
                handlers.evict(id, stored);
                return Promise.resolve();
              });
              throw notFoundError();
            }
          }
          if (stopped) throw shuttingDownError('same_request');
          // A replacement or eviction during the custody read wins.
          if (handlers.peek(id) !== stored) throw notFoundError();
          return stored.materialization;
        },
      },
      instructions: {
        'worker.catalog.materialize': async (params, context) => {
          if (stopped) throw shuttingDownError('same_idempotency_key');
          if (context.signal.aborted) throw cancelledError();
          const identity = catalogMaterializationIdentity(
            params.itemDescriptors,
            params.scope,
          );
          const bindings = catalogMaterializationSecretBindings(
            params.itemDescriptors,
          );
          const expectedGrants =
            bindings.length > 0 ? [params.materializationId] : [];
          if (
            identity.fingerprint !== params.expectedFingerprint ||
            identity.materializationId !== params.materializationId ||
            !sameStringList(params.secretGrantIds ?? [], expectedGrants)
          ) {
            // The shared handler refuses these with its typed invalidState.
            return handlers.instructions['worker.catalog.materialize'](
              params,
              context,
            );
          }

          const id = params.materializationId;
          const mcpDescriptors = params.itemDescriptors.filter(
            (
              descriptor,
            ): descriptor is CatalogMaterializationMcpServerDescriptor =>
              descriptor.kind === 'mcp_server',
          );
          const hasAccountMcp = mcpDescriptors.some(
            (descriptor) => descriptor.binding === 'account',
          );
          // Argument checks come before any custody I/O.
          if (
            mcpDescriptors.some(
              (descriptor) =>
                descriptor.binding !== 'device' &&
                descriptor.secretRefs.length > 0,
            )
          ) {
            throw invalidStateError(
              'Account-bound MCP servers cannot carry device secret references.',
            );
          }
          const requestedAccountId = requestedAccountOf(context);
          // Account-backed work names its account explicitly (custody must
          // match it); device-only work is owned by no account.
          if (hasAccountMcp && requestedAccountId === undefined) {
            throw accountRequiredError();
          }
          const owner: string | null = hasAccountMcp
            ? (requestedAccountId ?? null)
            : null;

          // Every call, replays included, registers as the id's in-flight
          // attempt before its first await, so a release at any later point
          // finds it and wins (CAN-9911 Run 3).
          const existingInFlight = inFlight.get(id);
          if (existingInFlight) {
            if (existingInFlight.accountId === owner) {
              return awaitWithCallerSignal(
                id,
                existingInFlight,
                context.signal,
              );
            }
            existingInFlight.flag.released = true;
            existingInFlight.controller.abort();
            inFlight.delete(id);
          }

          const flag = { released: false };
          const attemptController = new AbortController();
          const attemptSignal = attemptController.signal;
          const attemptContext: CanopyHandlerContext = {
            ...context,
            signal: attemptSignal,
          };
          const overtaken = (): boolean =>
            stopped || flag.released || attemptSignal.aborted;
          const throwIfOvertaken = (): void => {
            if (overtaken()) throw new AttemptReleasedSignal();
          };
          /** Settles an overtaken attempt: shutdown, release, or cancel. */
          const overtakenOutcome = (): WorkerCatalogMaterialization => {
            if (stopped) throw shuttingDownError('same_idempotency_key');
            if (flag.released) {
              return releasedResult(id, params.expectedFingerprint);
            }
            throw cancelledError();
          };
          const accountLists: AccountListMemo = new Map();
          const callCtx = {
            signal: attemptSignal,
            ...(owner !== null ? { expectedCloudAccountId: owner } : {}),
            accountLists,
            authorizePublish: async (): Promise<string | null> => {
              throwIfOvertaken();
              if (owner !== null) {
                if (!(await custodyIs(owner, 'same_idempotency_key'))) {
                  throw accountMismatchError();
                }
                throwIfOvertaken();
              }
              return owner;
            },
          };

          /**
           * A cached record under the same owner. Account-owned records are
           * re-resolved against a fresh bound cloud list: a ready record
           * whose connections changed is dropped, and a failed record whose
           * connections are current again (say, reconnected) is dropped so
           * the attempt resolves anew instead of replaying the failure.
           * Returns the cached answer, or null to materialize afresh.
           */
          const replayCached =
            async (): Promise<WorkerCatalogMaterialization | null> => {
              const cached = handlers.peek(id);
              if (
                !cached ||
                cached.owner !== owner ||
                cached.materialization.state === 'released'
              ) {
                return null;
              }
              if (owner === null) {
                return handlers.instructions['worker.catalog.materialize'](
                  params,
                  attemptContext,
                );
              }
              const current = await accountConnectionsStillCurrent(
                mcpDescriptors,
                owner,
                attemptSignal,
                accountLists,
              );
              if (overtaken()) return overtakenOutcome();
              const replay =
                cached.materialization.state === 'ready' ? current : !current;
              if (replay) {
                if (!(await custodyIs(owner, 'same_idempotency_key'))) {
                  throw accountMismatchError();
                }
                if (overtaken()) return overtakenOutcome();
                if (handlers.peek(id) === cached) {
                  return handlers.instructions['worker.catalog.materialize'](
                    params,
                    attemptContext,
                  );
                }
                return null;
              }
              await serialize(id, () => {
                handlers.evict(id, cached);
                return Promise.resolve();
              });
              return null;
            };

          const runSerializedCommit = (
            stageSecrets: boolean,
          ): Promise<WorkerCatalogMaterialization> =>
            serialize(id, async () => {
              if (stopped) throw shuttingDownError('same_idempotency_key');
              if (flag.released) {
                return releasedResult(id, params.expectedFingerprint);
              }
              if (attemptSignal.aborted) throw cancelledError();
              if (owner !== null) {
                if (!(await custodyIs(owner, 'same_idempotency_key'))) {
                  throw accountMismatchError();
                }
              }
              // Recheck after the queued custody read, before any secret is
              // staged or the worker handler runs.
              if (stopped) throw shuttingDownError('same_idempotency_key');
              if (flag.released) {
                return releasedResult(id, params.expectedFingerprint);
              }
              if (attemptSignal.aborted) throw cancelledError();
              const stored = handlers.peek(id);
              if (stored && stored.materialization.state !== 'released') {
                if (stored.owner === owner) {
                  return handlers.instructions['worker.catalog.materialize'](
                    params,
                    attemptContext,
                  );
                }
                // Another account's record never serves this owner.
                handlers.evict(id, stored);
              }

              let grant: ReturnType<ExecutionSecretGrants['stage']> | null =
                null;
              const onAbort = (): void => {
                grant?.revoke();
              };
              if (stageSecrets) {
                try {
                  grant = secrets.stage(
                    { operation: 'worker.catalog.materialize', key: id },
                    bindings,
                  );
                } catch (error) {
                  throw grantStageFailureError(error);
                }
                attemptSignal.addEventListener('abort', onAbort, {
                  once: true,
                });
              }
              try {
                return await callContextStorage.run(callCtx, () =>
                  handlers.instructions['worker.catalog.materialize'](
                    params,
                    attemptContext,
                  ),
                );
              } catch (error) {
                // A release or shutdown that overtook the attempt answers for
                // it, whatever the interrupted handler threw.
                if (stopped) throw shuttingDownError('same_idempotency_key');
                if (flag.released) {
                  return releasedResult(id, params.expectedFingerprint);
                }
                if (error instanceof AttemptReleasedSignal) {
                  throw cancelledError();
                }
                throw error;
              } finally {
                if (grant) {
                  attemptSignal.removeEventListener('abort', onAbort);
                  grant.revoke();
                }
              }
            });

          const runAttempt =
            async (): Promise<WorkerCatalogMaterialization> => {
              if (owner !== null) {
                if (!(await custodyIs(owner, 'same_idempotency_key'))) {
                  throw accountMismatchError();
                }
              }
              // Recheck after the initial custody read, before any work.
              if (overtaken()) return overtakenOutcome();
              const replayed = await replayCached();
              if (replayed !== null) return replayed;
              if (overtaken()) return overtakenOutcome();
              const hasDeviceMcp = mcpDescriptors.some(
                (descriptor) => descriptor.binding === 'device',
              );
              const hasAccountSecrets = mcpDescriptors.some(
                (descriptor) =>
                  descriptor.binding !== 'device' &&
                  descriptor.secretRefs.length > 0,
              );
              if (
                bindings.length === 0 &&
                !hasDeviceMcp &&
                !hasAccountSecrets
              ) {
                return runSerializedCommit(false);
              }
              const decision = await verifySecretDescriptors(
                mcpDescriptors,
                bindings,
                attemptSignal,
              );
              if (stopped) throw shuttingDownError('same_idempotency_key');
              if (flag.released) {
                return releasedResult(id, params.expectedFingerprint);
              }
              if (attemptSignal.aborted) throw cancelledError();
              return runSerializedCommit(
                decision === 'stage' && bindings.length > 0,
              );
            };

          // A release or shutdown that overtook the attempt answers for it,
          // whatever an interrupted read (say, the cloud list) threw, so a
          // released id is never handed a retry directive.
          const runMaterialize =
            async (): Promise<WorkerCatalogMaterialization> => {
              try {
                return await runAttempt();
              } catch (error) {
                if (stopped) throw shuttingDownError('same_idempotency_key');
                if (flag.released) {
                  return releasedResult(id, params.expectedFingerprint);
                }
                throw error;
              }
            };

          const attemptEntry: InFlightAttempt = {
            promise: runMaterialize(),
            controller: attemptController,
            flag,
            accountId: owner,
            waiters: 0,
          };
          inFlight.set(id, attemptEntry);
          // Prevent unhandled rejection when all callers abort before the inner promise settles,
          // and remove the entry as soon as the attempt finishes.
          attemptEntry.promise
            .catch(() => undefined)
            .finally(() => {
              if (inFlight.get(id) === attemptEntry) {
                inFlight.delete(id);
              }
            });
          return awaitWithCallerSignal(id, attemptEntry, context.signal);
        },
        'worker.catalog.materialization.release': async (params, context) => {
          const id = params.materializationId;
          const requestedAccountId = requestedAccountOf(context);
          const current = inFlight.get(id);
          const ownsAttempt =
            current !== undefined &&
            (current.accountId === null ||
              current.accountId === requestedAccountId);
          const initial = handlers.peek(id);
          if (
            !ownsAttempt &&
            (!initial || !visibleTo(initial, requestedAccountId))
          ) {
            throw notFoundError();
          }
          // Cancel the attempt this caller owns now, so it never publishes.
          if (ownsAttempt && current && inFlight.get(id) === current) {
            current.flag.released = true;
            current.controller.abort();
            inFlight.delete(id);
          }
          return serialize(id, async () => {
            const stored = handlers.peek(id);
            if (!stored || !visibleTo(stored, requestedAccountId)) {
              if (ownsAttempt) return { released: true };
              throw notFoundError();
            }
            if (stored.owner !== null) {
              const custodyMatches = await custodyIs(
                stored.owner,
                'same_request',
              );
              if (handlers.peek(id) !== stored) {
                if (ownsAttempt) return { released: true };
                throw notFoundError();
              }
              if (!custodyMatches) {
                handlers.evict(id, stored);
                return { released: true };
              }
            }
            return handlers.instructions[
              'worker.catalog.materialization.release'
            ](params, context);
          });
        },
      },
      streams: {},
    },
  });

  return {
    module,
    reader: {
      resolve: (materializationId, expectedCloudAccountId) => {
        const stored = handlers.peek(materializationId);
        if (!stored || !visibleTo(stored, expectedCloudAccountId)) return null;
        return handlers.reader.resolve(materializationId);
      },
    },
    revokeAllGrants: () => secrets.revokeAll(),
  };
}
