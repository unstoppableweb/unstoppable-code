import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { sharedKeysNameMarketplace } from '../../plugin-refs';
import { observePluginCopyReferences } from './plugin-copy-references';
import { isResourceOwner } from '@canopy/protocol/resource-owner';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  parseHarnessCompatibility,
  type PluginCopyProvenance,
} from '@canopy/protocol/plugins';
import type { PluginsCache, PluginsCacheV1 } from '../../types/plugins';

export type PluginReadProblem = 'damaged' | 'unsupported' | 'unreadable';

/** Reads never refuse (CAN-4481): `recovered` marks a best-effort read of a problem file. */
export type PluginReadHealth<Current, Legacy = never> =
  | { state: 'absent' }
  | { state: 'valid'; data: Current; recovered?: PluginReadProblem }
  | ([Legacy] extends [never]
      ? never
      : { state: 'legacy'; data: Legacy; recovered?: PluginReadProblem });

/** Strict decode for outgoing documents; reads go through the best-effort readers. */
export type PluginDecodeResult<Current, Legacy = never> =
  | { state: 'valid'; data: Current }
  | ([Legacy] extends [never] ? never : { state: 'legacy'; data: Legacy })
  | { state: 'unsupported'; version: number }
  | { state: 'damaged' };

export interface PluginCacheIndex {
  version: 1;
  entries: Record<
    string,
    {
      cachePath: string;
      sourceUrl: string;
      cachedAt: string;
      provenance?: PluginCopyProvenance;
    }
  >;
  retired?: Array<{ cachePath: string; retiredAt: string }>;
  /**
   * CAN-9968: every plugin someone else's share named on this computer, by
   * `sharedPluginKey`, and whether the strict source check refused it. Only
   * ever added to. `revision` (CAN-10046): the commit a share pinned the
   * copy to, until the person installs or updates it from the listing.
   */
  shared?: Record<string, { refused?: boolean; revision?: string }>;
  /** `shared` was damaged, so any plugin may have come from a share. */
  sharedUnknown?: boolean;
}

// Validate known fields without discarding provider extensions on republish.
const text = z.string();
const optionalText = text.optional();
// Older scanners copied display metadata from unvalidated manifests.
const displayText = z.preprocess(
  (value) => (typeof value === 'string' ? value : undefined),
  optionalText,
);
const requiredDisplayText = z.preprocess(
  (value) => (typeof value === 'string' ? value : ''),
  text,
);
const displayLanguages = z.preprocess(
  (value) =>
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
      ? value
      : undefined,
  z.array(text).optional(),
);
const count = z.number().int().nonnegative();
const owner = z.custom<ResourceOwner>(isResourceOwner).optional();
const details = z
  .looseObject({
    skills: z.array(
      z.looseObject({
        name: text,
        description: requiredDisplayText,
        path: text,
        userInvocable: z.boolean().optional(),
      }),
    ),
    agents: z.array(
      z.looseObject({
        name: text,
        description: requiredDisplayText,
        filePath: text,
      }),
    ),
    commands: z.array(
      z.looseObject({
        name: text,
        description: requiredDisplayText,
        filePath: text,
      }),
    ),
    apps: z
      .array(
        z.looseObject({
          name: text,
          description: requiredDisplayText,
          filePath: text,
        }),
      )
      .optional(),
    hooks: z.array(
      z.looseObject({
        event: text,
        matcher: displayText,
        hookType: text,
        command: optionalText,
      }),
    ),
    mcpServers: z.array(
      z.looseObject({
        name: text,
        type: z.enum(['command', 'http']),
        command: optionalText,
        args: z.array(text).optional(),
        url: optionalText,
      }),
    ),
    lspServers: z.array(
      z.looseObject({
        name: text,
        command: text,
        args: z.array(text).optional(),
        languages: displayLanguages,
      }),
    ),
    hasReadme: z.boolean(),
  })
  .nullable();
const externalSource = z.looseObject({
  source: optionalText,
  url: optionalText,
  sha: optionalText,
});
const provenance = z.looseObject({
  sourceUrl: text,
  sourceIdentityComplete: z.boolean().optional(),
  commit: optionalText,
  manifestRequired: z.boolean().optional(),
  installedAt: text,
  marketplaceEntryName: optionalText,
  installedName: optionalText,
  reinstalled: z.boolean().optional(),
  remoteSourceRestricted: z.boolean().optional(),
});
const metadata = {
  name: text,
  displayName: displayText,
  description: displayText,
  version: displayText,
  author: displayText,
  category: displayText,
  homepage: displayText,
  logoUrl: displayText,
  sourcePath: text,
  externalSource: externalSource.optional(),
  cachePath: optionalText,
  cachedAt: optionalText,
  provenance: provenance.optional(),
  sourceChanged: z.boolean().optional(),
  details: details.optional(),
};
const facet = z.looseObject({
  ...metadata,
  provider: z.enum(['claude', 'codex']),
  mode: z.enum(['native', 'compat']),
  installLocation: text,
  marketplacePath: optionalText,
});
const installStatus = z.looseObject({
  available: z.boolean(),
  installed: z.boolean(),
  enabled: z.boolean().optional(),
  version: displayText,
  installPath: optionalText,
  error: optionalText,
  installError: optionalText,
});
const plugin = z.looseObject({
  harnessCompatibility: z
    .unknown()
    .transform(parseHarnessCompatibility)
    .optional(),
  ...metadata,
  marketplaceId: text,
  owner,
  parked: z.boolean().optional(),
  tryNowPrompt: displayText,
  builtIn: z.boolean().optional(),
  curated: z.boolean().optional(),
  recommended: z.boolean().optional(),
  codexCompatDisabled: z.boolean().optional(),
  globalInstallStatus: z
    .looseObject({
      claude: installStatus.optional(),
      codex: installStatus.optional(),
      checkedAt: text,
    })
    .optional(),
  providerSupport: z.looseObject({
    claude: z.enum(['native', 'none']),
    codex: z.enum(['native', 'compat', 'none']),
  }),
  facets: z.looseObject({
    claude: facet
      .extend({ provider: z.literal('claude'), mode: z.literal('native') })
      .optional(),
    codex: facet
      .extend({ provider: z.literal('codex'), mode: z.literal('native') })
      .optional(),
    codexCompatibility: facet
      .extend({ provider: z.literal('codex'), mode: z.literal('compat') })
      .optional(),
  }),
});
const status = z.looseObject({
  provider: z.enum(['claude', 'codex']),
  state: z.enum(['valid', 'invalid']),
  accepted: z.boolean(),
  pluginCount: count,
  lastCheckedAt: text,
  error: optionalText,
  marketplaceName: optionalText,
  marketplacePath: optionalText,
  installLocation: optionalText,
  structurallyInvalidAtRevision: optionalText,
});
const marketplace = z
  .looseObject({
    id: text,
    name: z.unknown(),
    description: displayText,
    owner,
    sourceType: text,
    sourceUrl: text,
    builtIn: z.boolean().optional(),
    curated: z.boolean().optional(),
    removable: z.boolean().optional(),
    installLocation: text,
    lastUpdated: optionalText,
    pluginCount: count,
    plugins: z.array(plugin),
    providerStatus: z.looseObject({
      claude: status.extend({ provider: z.literal('claude') }),
      codex: status.extend({ provider: z.literal('codex') }),
    }),
    validProviders: z.array(z.enum(['claude', 'codex'])),
  })
  .transform((row) => ({
    ...row,
    name: typeof row.name === 'string' ? row.name : row.id,
  }));
const catalog: z.ZodType<PluginsCache> = z.looseObject({
  version: z.literal(2),
  lastRefreshed: text,
  lastProviderRefreshAt: optionalText,
  marketplaces: z.array(marketplace),
});
const legacyPlugin = z.looseObject({
  name: text,
  description: requiredDisplayText,
  version: requiredDisplayText,
  author: requiredDisplayText,
  category: requiredDisplayText,
  homepage: requiredDisplayText,
  sourcePath: text,
  marketplaceId: text,
  details,
  externalSource: z
    .looseObject({ url: optionalText, sha: optionalText })
    .nullable(),
  cachePath: text.nullable(),
  cachedAt: text.nullable(),
});
const legacyMarketplace = z
  .looseObject({
    id: text,
    name: z.unknown(),
    description: requiredDisplayText,
    sourceType: text,
    sourceUrl: text,
    installLocation: text,
    lastUpdated: text,
    pluginCount: count,
    plugins: z.array(legacyPlugin),
  })
  .transform((row) => ({
    ...row,
    name: typeof row.name === 'string' ? row.name : row.id,
  }));
const legacyCatalog: z.ZodType<PluginsCacheV1> = z.looseObject({
  version: z.literal(1),
  lastRefreshed: text,
  marketplaces: z.array(legacyMarketplace),
});
const indexEntry = z.looseObject({
  cachePath: text,
  sourceUrl: text,
  cachedAt: text,
  provenance: provenance.optional(),
});
const retiredEntry = z.looseObject({ cachePath: text, retiredAt: text });
const sharedPlugins = z.record(
  text,
  z.looseObject({
    refused: z.boolean().optional(),
    revision: z.string().max(64).optional(),
  }),
);
const index: z.ZodType<PluginCacheIndex> = z.looseObject({
  version: z.literal(1),
  entries: z.record(text, indexEntry),
  retired: z.array(retiredEntry).optional(),
  shared: sharedPlugins.optional(),
  sharedUnknown: z.boolean().optional(),
});
const versioned = z.looseObject({ version: z.number().int().nonnegative() });

function withCodexAcceptance(data: PluginsCache): PluginsCache {
  return {
    ...data,
    marketplaces: data.marketplaces.map((row) => {
      const codex = row.providerStatus.codex;
      return codex.state === 'invalid' && codex.accepted
        ? {
            ...row,
            validProviders: row.validProviders.filter(
              (provider) => provider !== 'codex',
            ),
            providerStatus: {
              ...row.providerStatus,
              codex: { ...codex, accepted: false },
            },
          }
        : row;
    }),
  };
}

export function decodePluginCatalog(
  value: unknown,
): PluginDecodeResult<PluginsCache, PluginsCacheV1> {
  const version = versioned.safeParse(value);
  if (!version.success) return { state: 'damaged' };
  if (version.data.version === 1) {
    const result = legacyCatalog.safeParse(value);
    return result.success
      ? { state: 'legacy', data: result.data }
      : { state: 'damaged' };
  }
  if (version.data.version !== 2)
    return { state: 'unsupported', version: version.data.version };
  const result = catalog.safeParse(value);
  if (!result.success) return { state: 'damaged' };
  return { state: 'valid', data: withCodexAcceptance(result.data) };
}

export function decodePluginCacheIndex(
  value: unknown,
): PluginDecodeResult<PluginCacheIndex> {
  const version = versioned.safeParse(value);
  if (!version.success) return { state: 'damaged' };
  if (version.data.version !== 1)
    return { state: 'unsupported', version: version.data.version };
  const result = index.safeParse(value);
  return result.success
    ? { state: 'valid', data: result.data }
    : { state: 'damaged' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Read as-is, keeping each marketplace row and plugin that decodes. Authority
// types are still decoded, so a malformed plugin is skipped, never trusted.
function salvageCatalogRows(
  value: unknown,
  version: 1 | 2,
): Record<string, unknown> {
  const record = isRecord(value) ? value : {};
  const { lastProviderRefreshAt, ...rest } = record;
  const row: z.ZodType = version === 1 ? legacyMarketplace : marketplace;
  const item: z.ZodType = version === 1 ? legacyPlugin : plugin;
  const rows = Array.isArray(record.marketplaces) ? record.marketplaces : [];
  return {
    ...rest,
    version,
    lastRefreshed:
      typeof record.lastRefreshed === 'string' ? record.lastRefreshed : '',
    ...(typeof lastProviderRefreshAt === 'string'
      ? { lastProviderRefreshAt }
      : {}),
    marketplaces: rows.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const plugins = Array.isArray(entry.plugins)
        ? entry.plugins.filter((candidate) => item.safeParse(candidate).success)
        : [];
      const candidate = { ...entry, plugins };
      return row.safeParse(candidate).success ? [candidate] : [];
    }),
  };
}

function recoverCatalog(
  value: unknown,
  problem: PluginReadProblem,
): PluginReadHealth<PluginsCache, PluginsCacheV1> {
  const version = versioned.safeParse(value);
  if (version.success && version.data.version === 1) {
    const legacy = legacyCatalog.safeParse(salvageCatalogRows(value, 1));
    if (legacy.success)
      return { state: 'legacy', data: legacy.data, recovered: problem };
  }
  const current = catalog.safeParse(salvageCatalogRows(value, 2));
  return {
    state: 'valid',
    data: current.success
      ? withCodexAcceptance(current.data)
      : { version: 2, lastRefreshed: '', marketplaces: [] },
    recovered: problem,
  };
}

function recoverIndex(
  value: unknown,
  problem: PluginReadProblem,
): PluginReadHealth<PluginCacheIndex> {
  const record = isRecord(value) ? value : {};
  const entries = isRecord(record.entries) ? record.entries : {};
  const shared = sharedPlugins.optional().safeParse(record.shared);
  const result = index.safeParse({
    ...record,
    version: 1,
    entries: Object.fromEntries(
      Object.entries(entries).filter(
        ([, entry]) => indexEntry.safeParse(entry).success,
      ),
    ),
    retired: Array.isArray(record.retired)
      ? record.retired.filter((entry) => retiredEntry.safeParse(entry).success)
      : undefined,
    shared: shared.success ? shared.data : undefined,
    sharedUnknown:
      !isRecord(value) || !shared.success || Boolean(record.sharedUnknown)
        ? true
        : undefined,
  });
  return {
    state: 'valid',
    data: result.success
      ? result.data
      : { version: 1, entries: {}, sharedUnknown: true },
    recovered: problem,
  };
}

const warned = new Set<string>();

// Once per file and problem until it reads healthy again, since every
// resolution rereads the catalog.
function noteReadProblem(
  filePath: string,
  problem: PluginReadProblem | undefined,
): void {
  if (!problem) {
    for (const entry of ['damaged', 'unsupported', 'unreadable'])
      warned.delete(`${filePath}\0${entry}`);
    return;
  }
  const key = `${filePath}\0${problem}`;
  if (warned.has(key)) return;
  warned.add(key);
  process.stderr.write(
    `[plugins] ${filePath} is ${problem}. Using the parts that can be read; the next plugin change rewrites it.\n`,
  );
}

type ReadBytes = (filePath: string) => Uint8Array;
type RawRead =
  | { state: 'absent' }
  | { state: 'parsed'; value: unknown; bytes: Uint8Array }
  | { state: 'failed'; problem: 'damaged' | 'unreadable' };

function readPluginJson(filePath: string, read: ReadBytes): RawRead {
  let bytes: Uint8Array;
  try {
    bytes = read(filePath);
  } catch (error) {
    return typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'failed', problem: 'unreadable' };
  }
  try {
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    );
    return { state: 'parsed', value, bytes };
  } catch {
    return { state: 'failed', problem: 'damaged' };
  }
}

// Observation is sticky for this lifetime. Keep one digest, not catalog DTOs or raw bytes.
let lastObservedCatalog: { filePath: string; digest: string } | undefined;

export function readPluginCatalog(
  filePath: string,
  read: ReadBytes = (file) => fs.readFileSync(file),
): PluginReadHealth<PluginsCache, PluginsCacheV1> {
  return readCatalogDocument(filePath, read, true);
}

function readCatalogDocument(
  filePath: string,
  read: ReadBytes,
  observe: boolean,
): PluginReadHealth<PluginsCache, PluginsCacheV1> {
  const raw = readPluginJson(filePath, read);
  if (raw.state === 'absent') {
    noteReadProblem(filePath, undefined);
    return raw;
  }
  if (raw.state === 'failed') {
    noteReadProblem(filePath, raw.problem);
    return recoverCatalog(undefined, raw.problem);
  }
  // Include recoverable references even when malformed rows are dropped below.
  const resolvedPath = path.resolve(filePath);
  const digest = createHash('sha256').update(raw.bytes).digest('hex');
  if (
    observe &&
    (lastObservedCatalog?.filePath !== resolvedPath ||
      lastObservedCatalog?.digest !== digest)
  ) {
    observePluginCopyReferences(
      raw.value,
      path.resolve(path.dirname(filePath), 'plugin-cache'),
    );
    lastObservedCatalog = { filePath: resolvedPath, digest };
  }
  const decoded = decodePluginCatalog(raw.value);
  if (decoded.state === 'valid' || decoded.state === 'legacy') {
    noteReadProblem(filePath, undefined);
    return decoded;
  }
  noteReadProblem(filePath, decoded.state);
  return recoverCatalog(raw.value, decoded.state);
}

export function readPluginCacheIndex(
  filePath: string,
  read: ReadBytes = (file) => fs.readFileSync(file),
): PluginReadHealth<PluginCacheIndex> {
  const raw = readPluginJson(filePath, read);
  if (raw.state === 'absent') {
    noteReadProblem(filePath, undefined);
    return raw;
  }
  if (raw.state === 'failed') {
    noteReadProblem(filePath, raw.problem);
    return recoverIndex(undefined, raw.problem);
  }
  const decoded = decodePluginCacheIndex(raw.value);
  if (decoded.state === 'valid') {
    noteReadProblem(filePath, undefined);
    return decoded;
  }
  noteReadProblem(filePath, decoded.state);
  return recoverIndex(raw.value, decoded.state);
}

async function readAsync<T>(
  filePath: string,
  decode: (filePath: string, read: ReadBytes) => T,
): Promise<T> {
  let bytes: Uint8Array;
  try {
    bytes = await fs.promises.readFile(filePath);
  } catch (error) {
    return decode(filePath, () => {
      throw error;
    });
  }
  return decode(filePath, () => bytes);
}

export function readPluginCatalogAsync(
  filePath: string,
): Promise<ReturnType<typeof readPluginCatalog>> {
  return readAsync(filePath, readPluginCatalog);
}

/**
 * The catalog read for a host that holds no plugin copies (CAN-9057): it never
 * observes copy references, so it publishes no reader lease and writes nothing.
 */
export function readPluginCatalogUnobservedAsync(
  filePath: string,
): Promise<ReturnType<typeof readPluginCatalog>> {
  return readAsync(filePath, (file, read) =>
    readCatalogDocument(file, read, false),
  );
}

export function readPluginCacheIndexAsync(
  filePath: string,
): Promise<ReturnType<typeof readPluginCacheIndex>> {
  return readAsync(filePath, readPluginCacheIndex);
}

/**
 * CAN-10040: Codex's app-server re-syncs every `source_type = "git"`
 * marketplace in its effective config once at startup, with Git LFS on. For
 * each git marketplace a share named, these `-c` overrides make that process
 * see it as a local marketplace rooted at the checkout Codex already keeps
 * (`.tmp/marketplaces/<name>` in the Codex home): it still lists the
 * marketplace and its plugins and never runs git for it. They live only in that process's
 * effective config; `config.toml` is never written. Other marketplaces sync
 * as before. Verified against Codex 0.169.0; re-check on a Codex bump.
 *
 * Read at every spawn, never cached. The config reader only knows the table
 * form Codex itself writes; other config forms get no override. That is the
 * boundary of a heuristic, not a fail-closed promise.
 */

export interface ConfiguredGitMarketplace {
  readonly name: string;
  /** Undefined when `source` is missing or a string this reader can't decode. */
  readonly source: string | undefined;
  /** The table selects a `ref` or `sparse_paths` of its source. */
  readonly selects?: true;
}

/**
 * A marketplace table header. Codex refuses names outside
 * `[A-Za-z0-9_-]+` before any git call (`validate_plugin_segment`), so other
 * names never need an override.
 */
const MARKETPLACE_HEADER =
  /^\s*\[\s*marketplaces\.([A-Za-z0-9_-]+)\s*\]\s*(?:#.*)?$/;
const STRING_KEY =
  /^\s*(source_type|source)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/;

function basicString(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(`"${raw}"`);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The `[marketplaces.<name>]` tables of `config.toml` whose `source_type` is `"git"`. */
export function configuredGitMarketplaces(
  configText: string,
): ConfiguredGitMarketplace[] {
  type Table = { type?: string; source?: string; selects?: true };
  const tables = new Map<string, Table>();
  let current: Table | undefined;
  for (const line of configText.split(/\r?\n/)) {
    // Any table header, including `[[arrays]]`, ends the current table.
    if (/^\s*\[/.test(line)) {
      const name = MARKETPLACE_HEADER.exec(line)?.[1];
      current = name === undefined ? undefined : (tables.get(name) ?? {});
      if (name !== undefined && current) tables.set(name, current);
      continue;
    }
    if (!current) continue;
    if (/^\s*["']?(ref|sparse_paths)["']?\s*=/.test(line))
      current.selects = true;
    const entry = STRING_KEY.exec(line);
    if (!entry) continue;
    const value = entry[2] !== undefined ? basicString(entry[2]) : entry[3];
    if (entry[1] === 'source_type') current.type = value;
    else current.source = value;
  }
  return [...tables]
    .filter(([, table]) => table.type === 'git')
    .map(([name, { source, selects }]) => ({
      name,
      source,
      ...(selects && { selects }),
    }));
}

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A TOML basic string, or undefined for text TOML can't hold (a lone surrogate). */
export function tomlBasicString(value: string): string | undefined {
  if (LONE_SURROGATE.test(value)) return undefined;
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '"' || char === '\\') out += `\\${char}`;
    else if (code < 0x20 || code === 0x7f)
      out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
    else out += char;
  }
  return `${out}"`;
}

/**
 * Whether a share named this marketplace: `'all'` when the record can't say
 * (no data dir, the host hook throws, or `sharedUnknown`), else the shared
 * keys.
 */
async function sharedRecord(
  hostDataDir: (() => string | undefined) | undefined,
): Promise<'all' | readonly string[]> {
  let dataDir: string | undefined;
  try {
    dataDir = hostDataDir?.();
  } catch {
    return 'all';
  }
  if (dataDir === undefined) return 'all';
  const index = await readPluginCacheIndexAsync(
    path.join(dataDir, 'plugin-cache-index.json'),
  );
  if (index.state === 'absent') return [];
  if (index.data.sharedUnknown) return 'all';
  return Object.keys(index.data.shared ?? {});
}

/**
 * A share named it by its repository, its config name or its source. A
 * source this reader couldn't decode, or an error, counts as named.
 */
function namedByShare(
  sharedKeys: readonly string[],
  name: string,
  source: string | undefined,
): boolean {
  if (source === undefined) return true;
  try {
    return sharedKeysNameMarketplace(sharedKeys, source, [
      { id: name, sourceUrl: source },
      ...(source.trim() ? [{ id: source.trim(), sourceUrl: source }] : []),
    ]);
  } catch {
    return true;
  }
}

export interface SharedMarketplaceGuardInput {
  /** The exact environment the app-server is spawned with. */
  readonly environment: NodeJS.ProcessEnv;
  readonly os?: NodeJS.Platform;
  /**
   * The host's data dir holding the share record (`plugin-cache-index.json`).
   * Missing, returning undefined or throwing: every git marketplace is
   * overridden.
   */
  readonly dataDir: (() => string | undefined) | undefined;
  readonly readConfig?: (file: string) => Promise<string>;
}

interface SharedMarketplaceGuard {
  readonly name: string;
  /** Where Codex keeps the checkout (`INSTALLED_MARKETPLACES_DIR`). */
  readonly root: string;
}

/** The share-named git marketplaces the guard pins; none on any failure. */
async function sharedMarketplaceGuards(
  input: SharedMarketplaceGuardInput,
): Promise<SharedMarketplaceGuard[]> {
  try {
    // An unsupported host resolves the home as core-platform does by default.
    const os = input.os ?? hostOperatingSystem() ?? undefined;
    const codexHome = resolveCodexHomeFromEnvironment({
      environment: input.environment,
      ...(os === undefined ? {} : { os }),
    });
    const pathImpl = os === 'win32' ? path.win32 : path.posix;
    if (codexHome === null || !pathImpl.isAbsolute(codexHome)) return [];
    const read =
      input.readConfig ??
      ((file: string): Promise<string> => readFile(file, 'utf8'));
    let configText: string;
    try {
      configText = await read(pathImpl.join(codexHome, 'config.toml'));
    } catch {
      return [];
    }
    const marketplaces = configuredGitMarketplaces(configText);
    if (marketplaces.length === 0) return [];
    const shared = await sharedRecord(input.dataDir);
    return marketplaces
      .filter(
        ({ name, source }) =>
          shared === 'all' || namedByShare(shared, name, source),
      )
      .map(({ name }) => ({
        name,
        root: pathImpl.join(codexHome, '.tmp', 'marketplaces', name),
      }));
  } catch {
    return [];
  }
}

/**
 * Every name this process has pinned a spawn with. A spawned app-server
 * keeps its flags until it exits, even after the config or share record
 * changes, so its refusal outlives a fresh read (CAN-10137).
 */
const spawnedGuardNames = new Set<string>();

/** The names some app-server this process started may still carry. */
export function spawnedMarketplaceGuardNames(): ReadonlySet<string> {
  return spawnedGuardNames;
}

/** The `-c` arguments that keep Codex from re-syncing share-named marketplaces. */
export async function sharedMarketplaceGuardArgs(
  input: SharedMarketplaceGuardInput,
): Promise<string[]> {
  const args: string[] = [];
  for (const { name, root } of await sharedMarketplaceGuards(input)) {
    spawnedGuardNames.add(name);
    args.push('-c', `marketplaces.${name}.source_type="local"`);
    const source = tomlBasicString(root);
    // Without a root Codex lists nothing for it, and still never fetches it.
    if (source !== undefined)
      args.push('-c', `marketplaces.${name}.source=${source}`);
  }
  return args;
}

/**
 * The Codex marketplace names those arguments would pin now. Codex answers
 * `marketplace/remove` for them with a session-flags refusal (CAN-10137),
 * so a host offers no Remove for them, nor for `spawnedMarketplaceGuardNames`.
 */
export async function sharedMarketplaceGuardNames(
  input: SharedMarketplaceGuardInput,
): Promise<string[]> {
  return (await sharedMarketplaceGuards(input)).map(({ name }) => name);
}
