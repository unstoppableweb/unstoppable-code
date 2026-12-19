import {
  access,
  lstat,
  readFile,
  open,
  opendir,
  constants,
  realpath,
  stat,
} from 'node:fs/promises';
import * as path from 'node:path';
import { resolvePluginPath } from '@canopy/plugin-interop';
import { cursorPluginFacetProvider } from '@canopy/plugin-interop/cursor-support';
import { cursorLoadsPluginMemberKind } from '@canopy/plugin-interop/cursor-support';
import { pluginHarnessCompatibility } from '@canopy/plugin-interop/harness-compatibility';
import { opencodeSupportsCommandHook } from '@canopy/plugin-interop/opencode-support';
import type {
  HarnessInstallItemRef,
  MarketplaceInfo,
  PluginInfo,
  PluginProviderFacet,
} from '@canopy/protocol/plugins';
import { harnessCopyFingerprint } from '@canopy/core-runtime/node/catalog/harness-copy-fingerprint';
import type {
  HarnessCopy,
  HarnessCopyFacts,
  StagedItem,
  StagedPlugin,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import { sessionHttpMcpHost } from '@canopy/core-runtime/node/catalog/plugin-stand-in-links';
import type { PluginManifest } from '../../types/plugins';
import { isPathInside } from '../lib/path-safety';
import { isUsablePluginCopyAsync, matchPluginSources } from './plugin-copy';

// ---------------------------------------------------------------------------
// One Add for every harness (CAN-6816): an installed plugin or skill as each
// harness's session finds it on disk. Read-only: nothing here installs,
// downloads or writes. Shared since CAN-9911 by the core daemon, which checks
// and records each harness, and Electron main, which serves the rows (outside
// changes and stand-ins) and reads the companion rule from them. Each passes
// its own data root's skill folders. Its own reads are asynchronous, so a
// served row never blocks the process it runs in.
// ---------------------------------------------------------------------------

/** The largest manifest or MCP table read; a bigger file reads as absent. */
const MAX_JSON_BYTES = 1024 * 1024;
// A single manifest must not monopolize the daemon's catalog write queue.
const MAX_MCP_REFERENCES = 64;
const MAX_MCP_BYTES = 4 * MAX_JSON_BYTES;

/** Check both path syntaxes before even probing a downloaded declaration. */
function manifestPaths(root: string, value: unknown): string[] {
  const paths: string[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (
      typeof entry !== 'string' ||
      !entry.trim() ||
      entry.includes('\0') ||
      entry.includes(':')
    )
      continue;
    // The catalog normalizer handles both separators, rooted paths and
    // parent escapes. Reject drive names and alternate streams above.
    const relative = resolvePluginPath(entry);
    if (relative === null) continue;
    const resolved = path.resolve(root, relative);
    if (isPathInside(root, resolved)) paths.push(resolved);
  }
  return paths;
}

/**
 * A JSON file inside `root` once every link is resolved, bounded in size;
 * `null` when it is missing, unreadable, too large, not a regular file, or
 * leads out of `root` (a downloaded plugin's link never points a read at
 * another file on this computer).
 */
async function readJsonInside<T>(
  root: string,
  file: string,
  budget?: { remaining: number },
): Promise<T | null> {
  try {
    const [realRoot, realFile] = await Promise.all([
      realpath(root),
      realpath(file),
    ]);
    if (!isPathInside(realRoot, realFile)) return null;
    const info = await stat(realFile);
    if (!info.isFile() || info.size > MAX_JSON_BYTES) return null;
    if (budget) {
      budget.remaining -= info.size;
      if (budget.remaining < 0) return null;
    }
    return JSON.parse(await readFile(realFile, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/** A real folder, not a link to one: a bound or absolute copy is read where it is. */
async function isRealDirectory(target: string): Promise<boolean> {
  try {
    const info = await lstat(target);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * A provider's plugin manifest; Claude lookups fall back to a Codex manifest
 * when no Claude manifest exists (the scanner's `readPluginManifest`).
 */
export async function loadPluginManifestAt(
  pluginPath: string,
  provider: 'claude' | 'codex' = 'claude',
): Promise<PluginManifest | null> {
  const codex = (): Promise<PluginManifest | null> =>
    readJsonInside<PluginManifest>(
      pluginPath,
      path.join(pluginPath, '.codex-plugin', 'plugin.json'),
    );
  if (provider === 'codex') return codex();
  return (
    (await readJsonInside<PluginManifest>(
      pluginPath,
      path.join(pluginPath, '.claude-plugin', 'plugin.json'),
    )) ?? codex()
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractMcpServers(
  config: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const servers =
    isRecord(config.mcpServers) && !Array.isArray(config.mcpServers)
      ? config.mcpServers
      : config;
  if (!isRecord(servers)) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, value] of Object.entries(servers))
    if (isRecord(value)) result[name] = value;
  return result;
}

/**
 * The MCP declarations an installed plugin bundles, read the way a session
 * reads them (the resolver's `readPluginMcpConfigObjects`): the manifest's
 * `mcpServers` (a file inside the plugin, a list of them, or inline), else
 * `.mcp.json`.
 */
export async function readInstalledPluginMcpServers(
  pluginPath: string,
  manifest: PluginManifest | null,
): Promise<Record<string, Record<string, unknown>>> {
  const manifestValue = manifest?.mcpServers;
  if (isRecord(manifestValue)) return extractMcpServers(manifestValue);
  if (Array.isArray(manifestValue) && manifestValue.length > MAX_MCP_REFERENCES)
    return {};
  const files = new Set<string>();
  for (const candidate of manifestPaths(
    pluginPath,
    manifestValue || '.mcp.json',
  )) {
    const file = await canonicalInside(pluginPath, candidate);
    if (file === null) continue;
    // Keep the last occurrence so later declarations still override earlier ones.
    files.delete(file);
    files.add(file);
  }
  const budget = { remaining: MAX_MCP_BYTES };
  const merged: Record<string, Record<string, unknown>> = {};
  for (const file of files) {
    const config = await readJsonInside<Record<string, unknown>>(
      pluginPath,
      file,
      budget,
    );
    if (budget.remaining < 0) return {};
    if (config) Object.assign(merged, extractMcpServers(config));
  }
  return merged;
}

/** The Cursor-family facet and OpenCode command hooks of a plugin row. */
export function pluginSessionFacts(
  plugin: PluginInfo,
): Pick<StagedPlugin, 'cursorProvider' | 'opencodeCommandHooks'> {
  return {
    cursorProvider: cursorPluginFacetProvider(plugin.facets),
    opencodeCommandHooks:
      plugin.facets.claude?.details?.hooks.filter(opencodeSupportsCommandHook)
        .length ?? 0,
  };
}

// Charge declarations before deduplication and every directory entry,
// including missing roots and children that are not markdown members.
const MAX_CONFINED_ENTRIES = 2_000;
const MAX_STAGING_BYTES = 4 * MAX_JSON_BYTES;

interface StagingBudget {
  entries: number;
  bytes: number;
}

function isAbsent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

interface StagedFacet {
  readonly usable: boolean;
  readonly folder: string;
  readonly members: number;
  readonly mcpHosts: string[];
}

/**
 * Count during confinement. Discovery only needs to know whether a file is
 * readable and nonempty. No harness needs markdown bodies or a second walk.
 */
async function confinedMemberCount(
  copy: string,
  realRoot: string,
  manifest: PluginManifest | null,
  provider: 'claude' | 'codex',
  budget: StagingBudget,
): Promise<number | null> {
  const files = new Set<string>();
  let count = 0;
  const include = async (file: string): Promise<boolean> => {
    try {
      const real = await realpath(file);
      if (!isPathInside(realRoot, real)) return false;
      if (files.has(real)) return true;
      files.add(real);
      const info = await stat(real);
      if (!info.isFile() || info.size > MAX_JSON_BYTES) return false;
      budget.bytes -= info.size;
      if (budget.bytes < 0) return false;
      if (info.size > 0) {
        await access(real, constants.R_OK);
        count++;
      }
      return true;
    } catch (error) {
      // A child without SKILL.md contributes no skill.
      return isAbsent(error);
    }
  };
  for (const key of ['skills', 'commands'] as const) {
    if (key === 'commands' && !cursorLoadsPluginMemberKind(provider, key))
      continue;
    const value = manifest?.[key];
    const declared = !value || value.length === 0 ? key : value;
    budget.entries -= Array.isArray(declared) ? declared.length : 1;
    if (budget.entries < 0) return null;
    const visited = new Set<string>();
    for (const root of new Set(manifestPaths(copy, declared))) {
      const real = await realpathOrNull(root);
      if (real === null || !isPathInside(realRoot, real) || visited.has(real))
        continue;
      visited.add(real);
      try {
        const info = await stat(real);
        if (info.isFile()) {
          if (
            key === 'commands' &&
            real.endsWith('.md') &&
            !(await include(real))
          )
            return null;
          continue;
        }
        if (!info.isDirectory()) continue;
        // A directory may itself exceed the budget. Stop enumerating it
        // without materializing the rest of its entries.
        for await (const child of await opendir(real)) {
          if (--budget.entries < 0) return null;
          if (key === 'skills' && child.isDirectory()) {
            if (!(await include(path.join(real, child.name, 'SKILL.md'))))
              return null;
          } else if (
            key === 'commands' &&
            child.isFile() &&
            child.name.endsWith('.md')
          ) {
            if (!(await include(path.join(real, child.name)))) return null;
          }
        }
      } catch {
        // An unreadable member root contributes no members.
        continue;
      }
    }
  }
  return count;
}

// Missing loose refs can fall back to packed refs. An unsafe or over-budget
// read rejects the entire candidate, even when source drift would allow it.
async function readProvenance(
  root: string,
  file: string,
  budget: StagingBudget,
): Promise<string | null> {
  if (--budget.entries < 0) throw new Error('Provenance entry limit');
  let real: string;
  try {
    real = await realpath(file);
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
  if (!isPathInside(root, real)) throw new Error('Provenance outside copy');
  const info = await stat(real);
  // The opaque-layout check also probes .git itself as a gitdir file.
  if (info.isDirectory() && path.basename(file) === '.git') return null;
  if (!info.isFile() || info.size > MAX_JSON_BYTES || info.size > budget.bytes)
    throw new Error('Invalid provenance file or size');
  budget.bytes -= info.size;
  const handle = await open(real, 'r');
  try {
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    if (bytesRead !== info.size || (await handle.stat()).size !== info.size)
      throw new Error('Provenance file changed');
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

async function stageFacet(
  folder: string,
  provider: 'claude' | 'codex',
  provenance: PluginProviderFacet['provenance'],
  budget: StagingBudget,
): Promise<StagedFacet | null> {
  const root = await realpathOrNull(folder);
  if (root === null) return null;
  // The provenance check can also read the Claude manifest.
  for (const dir of ['.claude-plugin', '.codex-plugin']) {
    try {
      const file = await realpath(path.join(folder, dir, 'plugin.json'));
      if (!isPathInside(root, file)) return null;
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_JSON_BYTES) return null;
    } catch (error) {
      if (!isAbsent(error)) return null;
    }
  }
  const manifest = await loadPluginManifestAt(folder, provider);
  const usable = await isUsablePluginCopyAsync(folder, provenance, (file) =>
    readProvenance(root, file, budget),
  ).catch(() => null);
  if (usable === null) return null;
  const markdown = await confinedMemberCount(
    folder,
    root,
    manifest,
    provider,
    budget,
  );
  if (markdown === null) return null;
  const servers = Object.values(
    await readInstalledPluginMcpServers(folder, manifest),
  );
  return {
    folder,
    usable,
    members: markdown + servers.length,
    mcpHosts: servers.flatMap((server) => {
      const host = sessionHttpMcpHost(server);
      return host === undefined ? [] : [host];
    }),
  };
}

/** A copy the session keeps (the resolver's `canKeepBoundPluginCopy`). */
function canKeepBoundCopy(
  facet: PluginProviderFacet,
  externalUrl: string | undefined,
  staged: StagedFacet,
): boolean {
  if (staged.usable) return true;
  // Drift or unqualified provenance keeps the installed copy (the session
  // warns and uses it); it is never an implicit Update.
  return (
    facet.provenance !== undefined &&
    externalUrl !== undefined &&
    matchPluginSources(
      facet.provenance.sourceUrl,
      externalUrl,
      facet.provenance.sourceIdentityComplete === true,
    ) === 'different'
  );
}

/**
 * Whether `candidate` stays inside one of the marketplace's checkouts once
 * links are resolved: a downloaded listing never points a plugin's folder
 * at another place on this computer.
 */
async function insideMarketplace(
  marketplace: Pick<MarketplaceInfo, 'installLocation' | 'providerStatus'>,
  candidate: string,
): Promise<boolean> {
  const real = await realpathOrNull(candidate);
  if (real === null) return false;
  const roots = [
    marketplace.installLocation,
    marketplace.providerStatus?.claude?.installLocation,
    marketplace.providerStatus?.codex?.installLocation,
  ].filter((root): root is string => typeof root === 'string' && root !== '');
  for (const root of roots) {
    const realRoot = await realpathOrNull(root);
    if (realRoot !== null && isPathInside(realRoot, real)) return true;
  }
  return false;
}

async function installedFacet(
  provider: 'claude' | 'codex',
  facet: PluginProviderFacet,
  marketplace: Pick<MarketplaceInfo, 'installLocation' | 'providerStatus'>,
): Promise<StagedFacet | null> {
  // The cache, install and marketplace candidates may refer to one copy.
  const inspected = new Map<string, StagedFacet | null>();
  const budget = { entries: MAX_CONFINED_ENTRIES, bytes: MAX_STAGING_BYTES };
  const inspect = async (folder: string): Promise<StagedFacet | null> => {
    const key = path.resolve(folder);
    const previous = inspected.get(key);
    if (previous !== undefined) return previous;
    const result = await stageFacet(folder, provider, facet.provenance, budget);
    inspected.set(key, result);
    return result;
  };
  const source = facet.externalSource;
  const externalUrl =
    source && typeof source === 'object' && 'url' in source
      ? source.url
      : undefined;
  if (facet.cachePath && (await isRealDirectory(facet.cachePath))) {
    const staged = await inspect(facet.cachePath);
    if (staged && canKeepBoundCopy(facet, externalUrl, staged)) return staged;
  }
  if (
    !externalUrl &&
    facet.installLocation &&
    (await exists(facet.installLocation)) &&
    (await insideMarketplace(marketplace, facet.installLocation))
  ) {
    const staged = await inspect(facet.installLocation);
    if (staged?.usable) return staged;
  }
  if (facet.sourcePath) {
    const resolved = path.isAbsolute(facet.sourcePath)
      ? path.resolve(facet.sourcePath)
      : path.resolve(marketplace.installLocation, facet.sourcePath);
    if (
      !path.isAbsolute(facet.sourcePath) &&
      !isPathInside(marketplace.installLocation, resolved)
    )
      return null;
    // A relative source path stays inside the marketplace checkout once
    // links are resolved too: a downloaded listing never points it out.
    if (!path.isAbsolute(facet.sourcePath)) {
      const [realMarketplace, realResolved] = await Promise.all([
        realpathOrNull(marketplace.installLocation),
        realpathOrNull(resolved),
      ]);
      if (
        realResolved !== null &&
        (realMarketplace === null ||
          !isPathInside(realMarketplace, realResolved))
      )
        return null;
    }
    if (
      (await exists(resolved)) &&
      (path.isAbsolute(facet.sourcePath)
        ? (await isRealDirectory(resolved)) &&
          (await insideMarketplace(marketplace, resolved))
        : true)
    ) {
      const staged = await inspect(resolved);
      if (staged?.usable) return staged;
    }
  }
  return null;
}

/**
 * A plugin row as each harness's session finds it on disk. `keepWithoutCopies`
 * (serving rows, CAN-6817): a plugin whose every copy is gone is still
 * staged, with no folders, so its harnesses read as removed; installing and
 * checking treat it as not installed.
 */
export async function stagedPluginFrom(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
  keepWithoutCopies = false,
): Promise<StagedPlugin | undefined> {
  const stage = (provider: 'claude' | 'codex'): Promise<StagedFacet | null> => {
    const facet = plugin.facets[provider];
    return facet
      ? installedFacet(provider, facet, marketplace)
      : Promise.resolve(null);
  };
  const [claude, codex] = await Promise.all([stage('claude'), stage('codex')]);
  if (!claude && !codex && !keepWithoutCopies) return undefined;
  return {
    kind: 'plugin',
    claudePath: claude?.folder ?? null,
    codexPath: codex?.folder ?? null,
    memberCounts: { claude: claude?.members ?? 0, codex: codex?.members ?? 0 },
    codexCompatDisabled: plugin.codexCompatDisabled === true,
    ...pluginSessionFacts(plugin),
    mcpHosts: { claude: claude?.mcpHosts ?? [], codex: codex?.mcpHosts ?? [] },
    compatibility: pluginHarnessCompatibility(plugin),
  };
}

/** A plugin's row in a catalog, matched as the plugin cache matches names. */
export function findCatalogPluginRow(
  marketplaces: readonly MarketplaceInfo[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
): { plugin: PluginInfo; marketplace: MarketplaceInfo } | undefined {
  const marketplace = marketplaces.find(
    (entry) => entry.id === item.marketplaceId,
  );
  const plugin = marketplace?.plugins.find(
    (entry) => entry.name.toLowerCase() === item.pluginName.toLowerCase(),
  );
  return marketplace && plugin ? { plugin, marketplace } : undefined;
}

/** Where one data root keeps its skills (the skill store's paths). */
export interface SkillFolders {
  /** `<data>/skills`. */
  readonly skillsRoot: string;
  /** The bundled skills folder, or `undefined` when there is none. */
  readonly bundledSkillsRoot: string | undefined;
  /** Whether a source id names the bundled skills. */
  isBuiltinSourceId(sourceId: string): boolean;
  /** One installed (non-bundled) skill's folder. */
  skillDir(sourceId: string, skillName: string): string;
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

/** The real path of `candidate` when it lies inside `root`, links resolved. */
async function canonicalInside(
  root: string,
  candidate: string,
): Promise<string | null> {
  const [realRoot, realCandidate] = await Promise.all([
    realpathOrNull(root),
    realpathOrNull(candidate),
  ]);
  return realRoot !== null &&
    realCandidate !== null &&
    isPathInside(realRoot, realCandidate)
    ? realCandidate
    : null;
}

/**
 * An installed skill as each harness's session finds it: its folder inside
 * the skills root (holding `SKILL.md`), and the canonical folder a Cursor
 * session copies (every link resolved, still inside the root).
 */
export async function stagedSkillFrom(
  folders: SkillFolders,
  item: { readonly sourceId: string; readonly skillName: string },
): Promise<StagedItem | undefined> {
  const builtin = folders.isBuiltinSourceId(item.sourceId);
  const root = builtin ? folders.bundledSkillsRoot : folders.skillsRoot;
  if (root === undefined) return undefined;
  const skillsRoot = path.resolve(root);
  const skillDir = path.resolve(
    builtin
      ? path.join(skillsRoot, item.skillName)
      : folders.skillDir(item.sourceId, item.skillName),
  );
  if (skillDir === skillsRoot || !isPathInside(skillsRoot, skillDir))
    return undefined;
  if (!(await exists(path.join(skillDir, 'SKILL.md')))) return undefined;
  // Every harness reads the folder only while it stays inside the skills
  // root once links are resolved; a Cursor-family session copies the
  // canonical folder itself.
  const canonical = await canonicalInside(skillsRoot, skillDir);
  const inside =
    canonical !== null && canonical !== (await realpathOrNull(skillsRoot));
  return {
    kind: 'skill',
    dir: inside ? skillDir : null,
    cursorDir: inside ? canonical : null,
  };
}

/** One staged item from a catalog snapshot and a data root's skill folders. */
export async function stagedItemFrom(
  item: HarnessInstallItemRef,
  catalog: () => Promise<readonly MarketplaceInfo[] | undefined>,
  folders: SkillFolders,
): Promise<StagedItem | undefined> {
  if (item.kind === 'skill') return stagedSkillFrom(folders, item);
  const marketplaces = await catalog();
  if (marketplaces === undefined) return undefined;
  const row = findCatalogPluginRow(marketplaces, item);
  return row === undefined
    ? undefined
    : stagedPluginFrom(row.plugin, row.marketplace);
}

/**
 * One instruction, including every entry of a resync, shares the digest of
 * each canonical folder. Cache failures too, so another harness cannot
 * restart an over-budget walk. Version lookup remains facet-specific.
 */
export function createFreshHarnessCopyReader(): (
  copy: HarnessCopy,
) => Promise<HarnessCopyFacts> {
  const fingerprints = new Map<string, Promise<string | undefined>>();
  return async (copy) => {
    const folder = await realpath(copy.folder);
    let pending = fingerprints.get(folder);
    if (!pending) {
      pending = harnessCopyFingerprint(folder, { fresh: true });
      fingerprints.set(folder, pending);
    }
    const fingerprint = await pending;
    if (fingerprint === undefined)
      throw new Error('Incomplete harness fingerprint');
    return copyFacts(copy, fingerprint);
  };
}

/** A served row may reuse a recent digest and ignore an unreadable copy. */
export async function readHarnessCopyFacts(
  copy: HarnessCopy,
): Promise<HarnessCopyFacts | undefined> {
  const fingerprint = await harnessCopyFingerprint(copy.folder);
  return fingerprint === undefined ? undefined : copyFacts(copy, fingerprint);
}

async function copyFacts(
  copy: HarnessCopy,
  fingerprint: string,
): Promise<HarnessCopyFacts> {
  if (copy.provider === 'skill') return { fingerprint };
  let version: string | undefined;
  try {
    const named = (await loadPluginManifestAt(copy.folder, copy.provider))
      ?.version;
    // A record keeps a short version string, never a manifest's whole value.
    version =
      typeof named === 'string' && named.trim() && named.length <= 128
        ? named
        : undefined;
  } catch {
    version = undefined;
  }
  return { fingerprint, ...(version !== undefined ? { version } : {}) };
}
