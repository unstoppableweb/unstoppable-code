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

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_MCP_REFERENCES = 64;
const MAX_MCP_BYTES = 4 * MAX_JSON_BYTES;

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
    const relative = resolvePluginPath(entry);
    if (relative === null) continue;
    const resolved = path.resolve(root, relative);
    if (isPathInside(root, resolved)) paths.push(resolved);
  }
  return paths;
}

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
        continue;
      }
    }
  }
  return count;
}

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

function canKeepBoundCopy(
  facet: PluginProviderFacet,
  externalUrl: string | undefined,
  staged: StagedFacet,
): boolean {
  if (staged.usable) return true;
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

export interface SkillFolders {
  readonly skillsRoot: string;
  readonly bundledSkillsRoot: string | undefined;
  isBuiltinSourceId(sourceId: string): boolean;
  skillDir(sourceId: string, skillName: string): string;
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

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
  const canonical = await canonicalInside(skillsRoot, skillDir);
  const inside =
    canonical !== null && canonical !== (await realpathOrNull(skillsRoot));
  return {
    kind: 'skill',
    dir: inside ? skillDir : null,
    cursorDir: inside ? canonical : null,
  };
}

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
    version =
      typeof named === 'string' && named.trim() && named.length <= 128
        ? named
        : undefined;
  } catch {
    version = undefined;
  }
  return { fingerprint, ...(version !== undefined ? { version } : {}) };
}
