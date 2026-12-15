import { access, readdir, readFile } from 'node:fs/promises';
import {
  basename,
  isAbsolute,
  join,
  normalize,
  posix,
  resolve,
  win32,
} from 'node:path';
import * as yaml from 'js-yaml';

import {
  canonicalInstalledItemRef,
  installedItemKey,
  parseInstalledItemKey,
} from '@canopy/protocol/installed-items';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  buildShareablePluginRef,
  getShareablePluginRefKey,
  normalizeGitHubRepoRef,
  normalizeShareablePluginRef,
  normalizeShareableSource,
  parseHarnessCompatibility,
  PLUGIN_MANIFEST_PREVIEW_README_MAX_LENGTH,
  sharedPluginRow,
  type ShareablePluginRef,
  type ShareablePluginSource,
  codexRefMarketplaces,
} from '@canopy/protocol/plugins';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  BUILT_IN_SKILL_SOURCE_ID,
  CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/skills';
import {
  CatalogShareablePluginRefSchema,
  isBoundedCanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyJsonValue,
  CatalogPluginCatalogListResult,
  CatalogPluginComponentReadParams,
  CatalogPluginComponentReadResult,
  CatalogPluginComponentTarget,
  CatalogPluginManifestPreviewParams,
  CatalogPluginManifestPreviewResult,
  CatalogPluginPortableEnableRefResolveParams,
  CatalogPluginPortableEnableRefResolveResult,
  CatalogPluginPortableRefsResolveParams,
  CatalogPluginPortableRefsResolveResult,
  CatalogPluginRecommendedInspectParams,
  CatalogPluginRecommendedInspectResult,
  CatalogPluginsCache,
  CatalogRecommendedPluginItem,
  CatalogShareablePluginRef,
} from '@canopy/protocol/canopy-core';
import {
  ContainedPathRefusedError,
  isPathInside,
  withContainedFile,
} from '../path-safety';
import { normalizeCodexCompatDisabledPlugins } from '../preferences/domain/field-normalizers';
import { normalizeParkedCodexPlugins } from '../preferences/domain/record-normalizers';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import {
  worktreeCheckoutName,
  worktreeCheckoutNameOfRow,
  worktreeIdOfRow,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import { readWorktreeList } from '../workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';
import { fitPortableRecord } from './plugin-record-fit';

/*
 * CAN-3166 S8: read-only storage readers under a daemon `dataRoot` for plugin
 * and marketplace reads. Never writes files, never observes plugin-copy
 * references (so publishes no reader lease), and never makes network requests.
 */

export interface PluginReadStorageOptions {
  readonly bundledPluginsDir?: string;
  readonly bundledSkillsDir?: string;
  readonly brandDisplayName?: string;
  readonly canopyJson?: CanopyJsonSourcePort;
  readonly platform?: 'darwin' | 'linux' | 'win32' | null;
}

const LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME = 'canopy-chat-plugins';
const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';
const BUILTIN_SKILL_SOURCE_ID = BUILT_IN_SKILL_SOURCE_ID;
const CATALOG_CHECKOUT_READ_LIMIT = 256 * 1024;
const DEFAULT_COMPONENT_READ_LIMIT = 4 * 1024 * 1024;
const CATALOG_FRONTMATTER_MAX_BYTES = 32 * 1024;
const CATALOG_FRONTMATTER_MAX_DEPTH = 32;
const FRONTMATTER_MAX_NODES = 2_000;
const SKILL_DESCRIPTION_READ_LIMIT = CATALOG_FRONTMATTER_MAX_BYTES + 1024;
const FRONT_MATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const VALID_ID_SEGMENT = /^[A-Za-z0-9._-]+$/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function toJsonValue(value: unknown): CanopyJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue);
  }
  if (isRecord(value)) {
    const out: Record<string, CanopyJsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  return null;
}

function toJsonObject(value: unknown): Record<string, CanopyJsonValue> {
  if (!isRecord(value)) return {};
  const out: Record<string, CanopyJsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = toJsonValue(v);
  }
  return out;
}

function isLegacyCodexChatMarketplace(marketplace: {
  id?: unknown;
  name?: unknown;
  sourceUrl?: unknown;
  providerStatus?: unknown;
}): boolean {
  const codexName =
    isRecord(marketplace.providerStatus) &&
    isRecord(marketplace.providerStatus.codex)
      ? marketplace.providerStatus.codex.marketplaceName
      : undefined;
  return (
    marketplace.id === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.name === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.sourceUrl === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    codexName === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME
  );
}

async function readJsonFileIfExists(filePath: string): Promise<unknown> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return undefined;
    return undefined;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Extracts `owner/repo` from GitHub URLs or `owner/repo` shorthand. */
function parseGitHubRepoString(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(
    trimmed,
  );
  if (sshMatch?.[1] && sshMatch[2]) {
    const candidate = `${sshMatch[1]}/${sshMatch[2]}`;
    return GITHUB_REPO_PATTERN.test(candidate)
      ? normalizeGitHubRepoRef(candidate)
      : null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.hostname.toLowerCase() !== 'github.com') return null;
      const segments = url.pathname
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean);
      if (segments.length < 2) return null;
      const owner = segments[0] ?? '';
      const repo = (segments[1] ?? '').replace(/\.git$/i, '');
      const candidate = `${owner}/${repo}`;
      return GITHUB_REPO_PATTERN.test(candidate)
        ? normalizeGitHubRepoRef(candidate)
        : null;
    } catch {
      return null;
    }
  }
  const clean = trimmed.replace(/\.git$/i, '');
  if (!GITHUB_REPO_PATTERN.test(clean)) return null;
  try {
    return normalizeGitHubRepoRef(clean);
  } catch {
    return null;
  }
}

const SSH_LOGIN_SCHEME = /^(?:ssh|git\+ssh|ssh\+git)$/i;
const REMOTE_ADDRESS = /^(\s*([a-z][a-z\d+.-]*):\/\/[\\/]*)([^/?#]*)([^?#]*)/i;
const WHATWG_SPECIAL_PROTOCOL = /^(?:https?|ftp|wss?):$/i;

function parseSafeUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Matches `stripPluginSourceCredentials` in
 * `@canopy/execution-engine/node/plugins/plugin-copy`: strips embedded remote
 * URL credentials while preserving file URLs and repository-selecting SSH
 * logins. Returns `''` when a secret-bearing URL cannot be sanitized safely.
 */
function stripPluginSourceCredentials(source: string): string {
  const helper = /^(\s*(?:[a-z][a-z\d+.-]*::)+)([\s\S]*)$/i.exec(source);
  const helperPrefix = helper?.[1] ?? '';
  const address = helper?.[2] ?? source;
  if (/^\s*file:\/\//i.test(address)) return source;
  const remote = REMOTE_ADDRESS.exec(address);
  let stripped = address;
  if (remote) {
    const [, prefix, scheme, authority, urlPath] = remote;
    const at = authority.lastIndexOf('@');
    const login =
      at >= 0 && SSH_LOGIN_SCHEME.test(scheme)
        ? `${authority.slice(0, at).split(':')[0]}@`
        : '';
    stripped = `${prefix}${login}${authority.slice(at + 1)}${urlPath}`;
  }
  const parsed = parseSafeUrl(stripped);
  const special =
    parsed !== undefined && WHATWG_SPECIAL_PROTOCOL.test(parsed.protocol);
  const hiddenLogin =
    special && (parsed.username !== '' || parsed.password !== '');
  if (stripped === address && !hiddenLogin) return source;
  if (!special) {
    return remote && !WHATWG_SPECIAL_PROTOCOL.test(`${remote[2]}:`)
      ? helperPrefix + stripped
      : '';
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return helperPrefix + parsed.href;
}

function redactProvenanceRecord(value: CanopyJsonValue): CanopyJsonValue {
  if (!isRecord(value) || typeof value.sourceUrl !== 'string') return value;
  return {
    ...value,
    sourceUrl: stripPluginSourceCredentials(value.sourceUrl),
  };
}

function redactPluginEntryProvenance(
  base: Record<string, CanopyJsonValue>,
): Record<string, CanopyJsonValue> {
  const next: Record<string, CanopyJsonValue> = { ...base };
  if ('provenance' in next && next.provenance !== undefined) {
    next.provenance = redactProvenanceRecord(next.provenance);
  }
  if (isRecord(next.facets)) {
    const nextFacets: Record<string, CanopyJsonValue> = { ...next.facets };
    for (const facetKey of ['claude', 'codex', 'codexCompatibility'] as const) {
      const facet = nextFacets[facetKey];
      if (
        isRecord(facet) &&
        'provenance' in facet &&
        facet.provenance !== undefined
      ) {
        nextFacets[facetKey] = {
          ...facet,
          provenance: redactProvenanceRecord(facet.provenance),
        };
      }
    }
    next.facets = nextFacets;
  }
  return next;
}

/** A catalog plugin row as the daemon sends it: JSON, credential-free provenance. */
export function toPortablePluginRow(
  row: unknown,
): Record<string, CanopyJsonValue> {
  return redactPluginEntryProvenance(toJsonObject(row));
}

function normalizeMarketplaceEntry(
  raw: Record<string, unknown>,
): CatalogPluginsCache['marketplaces'][number] | null {
  if (typeof raw.id !== 'string' || !raw.id) return null;
  const id = raw.id;
  const name = typeof raw.name === 'string' && raw.name ? raw.name : id;
  const sourceType = typeof raw.sourceType === 'string' ? raw.sourceType : '';
  const sourceUrl = typeof raw.sourceUrl === 'string' ? raw.sourceUrl : '';
  const installLocation =
    typeof raw.installLocation === 'string' ? raw.installLocation : '';
  const pluginsRaw = Array.isArray(raw.plugins) ? raw.plugins : [];
  const plugins: CatalogPluginsCache['marketplaces'][number]['plugins'] = [];
  for (const entry of pluginsRaw) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      typeof entry.marketplaceId !== 'string' ||
      typeof entry.sourcePath !== 'string'
    ) {
      continue;
    }
    const base = redactPluginEntryProvenance(toJsonObject(entry));
    plugins.push({
      ...base,
      name: entry.name,
      marketplaceId: entry.marketplaceId,
      sourcePath: entry.sourcePath,
    });
  }
  const pluginCount =
    typeof raw.pluginCount === 'number' &&
    Number.isInteger(raw.pluginCount) &&
    raw.pluginCount >= 0
      ? raw.pluginCount
      : plugins.length;
  const normalized = toJsonObject(raw);
  // Mirror catalog-read-health's withCodexAcceptance normalization.
  if (
    isRecord(normalized.providerStatus) &&
    isRecord(normalized.providerStatus.codex) &&
    normalized.providerStatus.codex.state === 'invalid' &&
    normalized.providerStatus.codex.accepted === true
  ) {
    normalized.providerStatus = {
      ...normalized.providerStatus,
      codex: {
        ...normalized.providerStatus.codex,
        accepted: false,
      },
    };
    if (Array.isArray(normalized.validProviders)) {
      normalized.validProviders = normalized.validProviders.filter(
        (provider: CanopyJsonValue) => provider !== 'codex',
      );
    }
  }
  return {
    ...normalized,
    id,
    name,
    sourceType,
    sourceUrl,
    installLocation,
    pluginCount,
    plugins,
  };
}

export type DaemonPluginsCacheRead =
  | { readonly state: 'absent' }
  | { readonly state: 'legacy' }
  | { readonly state: 'valid'; readonly cache: CatalogPluginsCache };

async function applyPreferencesOverlay(
  dataRoot: string,
  cache: CatalogPluginsCache,
): Promise<CatalogPluginsCache> {
  // preferences.json is a versioned envelope; the settings live under
  // `preferences`. Both lists go through the same normalizers Electron main's
  // preferences read uses, so malformed entries are dropped the same way. An
  // unreadable envelope reads as empty lists, as the defaults do in-process.
  const prefs = readPreferencesEnvelopeRecord(
    await readJsonFileIfExists(join(dataRoot, 'preferences.json')),
  );
  const disabled = new Set(
    normalizeCodexCompatDisabledPlugins(prefs?.codexCompatDisabledPlugins),
  );
  const parkedEntries = normalizeParkedCodexPlugins(prefs?.parkedCodexPlugins);
  const marketplaceViews = cache.marketplaces.map((marketplace) => {
    const providerStatus = isRecord(marketplace.providerStatus)
      ? marketplace.providerStatus
      : null;
    const claudeStatus =
      providerStatus && isRecord(providerStatus.claude)
        ? providerStatus.claude
        : null;
    const codexStatus =
      providerStatus && isRecord(providerStatus.codex)
        ? providerStatus.codex
        : null;
    return {
      id: marketplace.id,
      name: marketplace.name,
      providerStatus: {
        ...(typeof claudeStatus?.marketplaceName === 'string'
          ? { claude: { marketplaceName: claudeStatus.marketplaceName } }
          : {}),
        ...(typeof codexStatus?.marketplaceName === 'string'
          ? { codex: { marketplaceName: codexStatus.marketplaceName } }
          : {}),
      },
    };
  });
  const parkedKeys = new Set<string>();
  for (const entry of parkedEntries) {
    const parsedRef = parseInstalledItemKey(entry.key);
    if (!parsedRef) continue;
    parkedKeys.add(
      installedItemKey(canonicalInstalledItemRef(parsedRef, marketplaceViews)),
    );
  }
  return {
    ...cache,
    marketplaces: cache.marketplaces.map((marketplace) => ({
      ...marketplace,
      plugins: marketplace.plugins.map((plugin) => {
        const compatKey = `${marketplace.id}/${plugin.name.toLowerCase()}`;
        const installedKey = installedItemKey({
          kind: 'plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        });
        const next: CatalogPluginsCache['marketplaces'][number]['plugins'][number] =
          { ...plugin };
        // Same shape as Electron main's overlay: always a boolean.
        next.codexCompatDisabled = disabled.has(compatKey);
        if (parkedKeys.has(installedKey)) {
          next.parked = true;
        }
        return next;
      }),
    })),
  };
}

/**
 * Unobserved read of `${dataRoot}/plugins-cache.json`. Never writes and never
 * acquires or publishes plugin-copy reader leases.
 */
export async function readDaemonPluginsCache(
  dataRoot: string,
): Promise<DaemonPluginsCacheRead> {
  let rawBytes: string;
  try {
    rawBytes = await readFile(join(dataRoot, 'plugins-cache.json'), 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return { state: 'absent' };
    throw new PluginCatalogUnavailableError(
      'Plugin catalog requires host recovery.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes);
  } catch {
    throw new PluginCatalogUnavailableError(
      'Plugin catalog requires host recovery.',
    );
  }
  if (!isRecord(parsed)) {
    throw new PluginCatalogUnavailableError(
      'Plugin catalog requires host recovery.',
    );
  }
  if (parsed.version === 1) return { state: 'legacy' };
  if (parsed.version !== 2) {
    throw new PluginCatalogUnavailableError(
      'Plugin catalog requires host recovery.',
    );
  }
  const marketplacesRaw = Array.isArray(parsed.marketplaces)
    ? parsed.marketplaces
    : [];
  const marketplaces: CatalogPluginsCache['marketplaces'] = [];
  for (const entry of marketplacesRaw) {
    if (!isRecord(entry) || isLegacyCodexChatMarketplace(entry)) continue;
    const normalized = normalizeMarketplaceEntry(entry);
    if (normalized) marketplaces.push(normalized);
  }
  const baseCache: CatalogPluginsCache = {
    version: 2,
    lastRefreshed:
      typeof parsed.lastRefreshed === 'string' ? parsed.lastRefreshed : '',
    ...(typeof parsed.lastProviderRefreshAt === 'string'
      ? { lastProviderRefreshAt: parsed.lastProviderRefreshAt }
      : {}),
    marketplaces,
  };
  return {
    state: 'valid',
    cache: await applyPreferencesOverlay(dataRoot, baseCache),
  };
}

// ---- Component Read ----

function marketplaceInstallLocation(
  marketplace: CatalogPluginsCache['marketplaces'][number],
): string {
  return typeof marketplace.installLocation === 'string'
    ? marketplace.installLocation
    : '';
}

function stripHostPathFields(
  record: Record<string, CanopyJsonValue>,
  keys: readonly string[],
): Record<string, CanopyJsonValue> {
  const next: Record<string, CanopyJsonValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (keys.includes(key)) continue;
    next[key] = value;
  }
  return next;
}

function isAbsoluteHostPath(value: string): boolean {
  return (
    isAbsolute(value) || posix.isAbsolute(value) || win32.isAbsolute(value)
  );
}

function toPortableSourcePath(value: string): string {
  return isAbsoluteHostPath(value) ? '' : value;
}

/**
 * Strips host-local filesystem path fields (`installLocation`, `marketplacePath`,
 * `cachePath`, `installPath`, and absolute `sourcePath` values at plugin and
 * facet level while preserving relative marketplace paths) from a cached
 * marketplace snapshot before it crosses the portable
 * `core.catalog.plugin.marketplaces.*` protocol boundary. Trusted host adapters
 * re-project local paths when needed. Every row is also made to fit the read
 * contract ({@link fitPortableRecord}), so one oversized field can't fail the
 * whole answer.
 */
export function toPortablePluginsCache(
  cache: CatalogPluginsCache,
): CatalogPluginsCache {
  return {
    ...cache,
    marketplaces: cache.marketplaces.map((marketplace) => {
      const strippedMarketplace = stripHostPathFields(marketplace, [
        'installLocation',
        'marketplacePath',
        'plugins',
      ]);
      if (isRecord(strippedMarketplace.providerStatus)) {
        const nextStatus: Record<string, CanopyJsonValue> = {
          ...strippedMarketplace.providerStatus,
        };
        for (const providerKey of ['claude', 'codex'] as const) {
          const status = nextStatus[providerKey];
          if (isRecord(status)) {
            nextStatus[providerKey] = stripHostPathFields(status, [
              'installLocation',
              'marketplacePath',
            ]);
          }
        }
        strippedMarketplace.providerStatus = nextStatus;
      }
      const portablePlugins = marketplace.plugins.map((plugin) => {
        const strippedPlugin = stripHostPathFields(plugin, [
          'cachePath',
          'installPath',
        ]);
        if (isRecord(strippedPlugin.globalInstallStatus)) {
          const nextInstallStatus: Record<string, CanopyJsonValue> = {
            ...strippedPlugin.globalInstallStatus,
          };
          for (const provider of ['claude', 'codex'] as const) {
            const status = nextInstallStatus[provider];
            if (isRecord(status)) {
              nextInstallStatus[provider] = stripHostPathFields(status, [
                'installPath',
              ]);
            }
          }
          strippedPlugin.globalInstallStatus = nextInstallStatus;
        }
        if (isRecord(strippedPlugin.facets)) {
          const nextFacets: Record<string, CanopyJsonValue> = {
            ...strippedPlugin.facets,
          };
          for (const facetKey of [
            'claude',
            'codex',
            'codexCompatibility',
          ] as const) {
            const facet = nextFacets[facetKey];
            if (isRecord(facet)) {
              const strippedFacet = stripHostPathFields(facet, [
                'installLocation',
                'marketplacePath',
                'cachePath',
                'installPath',
              ]);
              if (
                typeof strippedFacet.sourcePath === 'string' &&
                isAbsoluteHostPath(strippedFacet.sourcePath)
              ) {
                delete strippedFacet.sourcePath;
              }
              nextFacets[facetKey] = strippedFacet;
            }
          }
          strippedPlugin.facets = nextFacets;
        }
        return {
          ...fitPortableRecord(strippedPlugin),
          name: plugin.name,
          marketplaceId: plugin.marketplaceId,
          sourcePath: toPortableSourcePath(plugin.sourcePath),
        };
      });
      return {
        ...fitPortableRecord(strippedMarketplace),
        id: marketplace.id,
        name: marketplace.name,
        sourceType: marketplace.sourceType,
        sourceUrl: marketplace.sourceUrl,
        pluginCount: marketplace.pluginCount,
        plugins: portablePlugins,
      };
    }),
  };
}

function addFacetTrustedRoots(
  roots: Set<string>,
  marketplace: CatalogPluginsCache['marketplaces'][number],
  facet: Record<string, unknown>,
): void {
  const facetInstallLocation =
    typeof facet.installLocation === 'string' && facet.installLocation
      ? facet.installLocation
      : undefined;
  const mktLocation = marketplaceInstallLocation(marketplace);
  if (facetInstallLocation) {
    roots.add(resolve(facetInstallLocation));
  }
  if (typeof facet.cachePath === 'string' && facet.cachePath) {
    roots.add(resolve(facet.cachePath));
  }
  if (typeof facet.sourcePath !== 'string' || !facet.sourcePath) {
    return;
  }
  if (isAbsolute(facet.sourcePath)) {
    roots.add(normalize(facet.sourcePath));
  } else if (facetInstallLocation) {
    const resolved = resolve(facetInstallLocation, facet.sourcePath);
    if (isPathInside(facetInstallLocation, resolved)) {
      roots.add(resolved);
    }
  } else if (mktLocation) {
    const resolved = resolve(mktLocation, facet.sourcePath);
    if (isPathInside(mktLocation, resolved)) {
      roots.add(resolved);
    }
  }
}

function collectTrustedPluginRoots(
  cache: CatalogPluginsCache | null,
  dataRoot: string,
  bundledPluginsDir?: string,
): string[] {
  const roots = new Set<string>();
  roots.add(resolve(dataRoot, 'plugin-cache'));
  if (bundledPluginsDir) roots.add(resolve(bundledPluginsDir));
  if (!cache) return Array.from(roots);
  for (const marketplace of cache.marketplaces) {
    const validProviders = Array.isArray(marketplace.validProviders)
      ? marketplace.validProviders
      : [];
    const mktLocation = marketplaceInstallLocation(marketplace);
    if (mktLocation && validProviders.length > 0) {
      roots.add(resolve(mktLocation));
    }
    if (isRecord(marketplace.providerStatus)) {
      for (const providerKey of ['claude', 'codex'] as const) {
        const status = marketplace.providerStatus[providerKey];
        if (
          isRecord(status) &&
          status.state === 'valid' &&
          typeof status.installLocation === 'string' &&
          status.installLocation
        ) {
          roots.add(resolve(status.installLocation));
        }
      }
    }
    for (const plugin of marketplace.plugins) {
      if (typeof plugin.cachePath === 'string' && plugin.cachePath) {
        roots.add(resolve(plugin.cachePath));
      }
      if (!isRecord(plugin.facets)) continue;
      for (const facetKey of [
        'claude',
        'codex',
        'codexCompatibility',
      ] as const) {
        const facet = plugin.facets[facetKey];
        if (!isRecord(facet)) continue;
        addFacetTrustedRoots(roots, marketplace, facet);
      }
    }
  }
  return Array.from(roots);
}

class FrontmatterBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrontmatterBudgetError';
  }
}

function isFrontmatterRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

interface FrontmatterConversionBudget {
  nodes: number;
  readonly seen: Set<object>;
}

function toFrontmatterJsonValue(
  value: unknown,
  depth: number,
  budget: FrontmatterConversionBudget,
): CanopyJsonValue {
  if (depth > CATALOG_FRONTMATTER_MAX_DEPTH) {
    throw new FrontmatterBudgetError('Front matter nesting limit exceeded.');
  }
  budget.nodes += 1;
  if (budget.nodes > FRONTMATTER_MAX_NODES) {
    throw new FrontmatterBudgetError('Front matter node limit exceeded.');
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    if (budget.seen.has(value)) {
      throw new FrontmatterBudgetError('Front matter repeated reference.');
    }
    budget.seen.add(value);
    const items: CanopyJsonValue[] = [];
    for (const item of value) {
      items.push(toFrontmatterJsonValue(item, depth + 1, budget));
    }
    return items;
  }
  if (isFrontmatterRecord(value)) {
    if (budget.seen.has(value)) {
      throw new FrontmatterBudgetError('Front matter repeated reference.');
    }
    budget.seen.add(value);
    const record: Record<string, CanopyJsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      record[k] = toFrontmatterJsonValue(v, depth + 1, budget);
    }
    return record;
  }
  return null;
}

function toFrontmatterJsonObject(
  value: Record<string, unknown>,
): Record<string, CanopyJsonValue> {
  const budget: FrontmatterConversionBudget = {
    nodes: 1,
    seen: new Set<object>([value]),
  };
  const result: Record<string, CanopyJsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    result[k] = toFrontmatterJsonValue(v, 1, budget);
  }
  return result;
}

/**
 * Bounded YAML frontmatter parser: caps frontmatter size, rejects documents
 * that could expand YAML aliases (`&` and `*`, including sequence keys under
 * `CORE_SCHEMA`), and bounds nesting depth under `yaml.CORE_SCHEMA`.
 */
function hasYamlAnchorState(state: unknown): boolean {
  if (!isRecord(state)) return false;
  if (typeof state.anchor === 'string' && state.anchor.length > 0) return true;
  if (isRecord(state.anchorMap) && Object.keys(state.anchorMap).length > 0) {
    return true;
  }
  return false;
}

export function parseBoundedFrontmatterRecord(
  source: string,
): Record<string, unknown> | null {
  if (source.length > CATALOG_FRONTMATTER_MAX_BYTES) {
    return null;
  }
  let depth = 0;
  let nodes = 0;
  const parsed: unknown = yaml.load(source, {
    schema: yaml.CORE_SCHEMA,
    listener(event, state): void {
      if (hasYamlAnchorState(state)) {
        throw new FrontmatterBudgetError(
          'Front matter YAML anchors are not permitted.',
        );
      }
      if (event === 'open') {
        depth += 1;
        nodes += 1;
        if (
          depth > CATALOG_FRONTMATTER_MAX_DEPTH ||
          nodes > FRONTMATTER_MAX_NODES
        ) {
          throw new FrontmatterBudgetError(
            'Front matter nesting limit exceeded.',
          );
        }
      } else {
        depth -= 1;
      }
    },
  });
  return isFrontmatterRecord(parsed) ? parsed : null;
}

function extractSkillDescriptionFromFrontmatter(raw: string): string {
  const match = FRONT_MATTER_PATTERN.exec(raw);
  const source = match?.[1];
  if (source === undefined || !match) return '';
  try {
    const parsed = parseBoundedFrontmatterRecord(source);
    if (
      !parsed ||
      !Object.prototype.hasOwnProperty.call(parsed, 'description')
    ) {
      return '';
    }
    return typeof parsed.description === 'string' ? parsed.description : '';
  } catch {
    return '';
  }
}

function parseFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, CanopyJsonValue>;
  body: string;
} {
  const match = FRONT_MATTER_PATTERN.exec(raw);
  const source = match?.[1];
  if (source === undefined || !match) return { frontmatter: {}, body: raw };
  let frontmatter: Record<string, CanopyJsonValue> = {};
  try {
    const parsed = parseBoundedFrontmatterRecord(source);
    if (parsed) {
      frontmatter = toFrontmatterJsonObject(parsed);
    }
  } catch {
    // Keep the body-stripping behavior, but ignore malformed or unbounded metadata.
  }
  return {
    frontmatter,
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}

/**
 * Bounded frontmatter parser for pre-install catalog checkout files, matching
 * `parseCatalogFrontmatterAndBody` in Electron main: caps frontmatter size,
 * rejects potential YAML alias expansion (`&` and `*`), and bounds nesting
 * depth under `yaml.CORE_SCHEMA`.
 */
function parseCatalogFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, CanopyJsonValue>;
  body: string;
} {
  return parseFrontmatterAndBody(raw);
}

function isSafeRelativePath(candidate: string): boolean {
  if (candidate.includes('\0')) return false;
  if (candidate.length === 0) return true;
  if (
    isAbsolute(candidate) ||
    candidate.startsWith('/') ||
    candidate.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX.test(candidate)
  ) {
    return false;
  }
  return true;
}

function resolveComponentTargetRoot(
  target: CatalogPluginComponentTarget,
  cache: CatalogPluginsCache | null,
  dataRoot: string,
): string | null {
  if (target.kind === 'plugin-cache') {
    return resolve(dataRoot, 'plugin-cache');
  }
  if (!cache) return null;
  const marketplace = cache.marketplaces.find(
    (entry) => entry.id === target.marketplaceId,
  );
  if (!marketplace) return null;

  if (target.kind === 'marketplace') {
    const provider = target.provider ?? 'primary';
    if (provider === 'primary') {
      const validProviders = Array.isArray(marketplace.validProviders)
        ? marketplace.validProviders
        : [];
      const mktLocation = marketplaceInstallLocation(marketplace);
      return mktLocation && validProviders.length > 0
        ? resolve(mktLocation)
        : null;
    }
    if (!isRecord(marketplace.providerStatus)) return null;
    const status = marketplace.providerStatus[provider];
    return isRecord(status) &&
      status.state === 'valid' &&
      typeof status.installLocation === 'string' &&
      status.installLocation
      ? resolve(status.installLocation)
      : null;
  }

  const plugin = marketplace.plugins.find(
    (entry) => entry.name.toLowerCase() === target.pluginName.toLowerCase(),
  );
  if (!plugin || !isRecord(plugin.facets)) return null;
  const facet = plugin.facets[target.facet];
  if (!isRecord(facet)) return null;
  const rootField = target.rootField ?? 'installLocation';
  if (rootField === 'installLocation') {
    return typeof facet.installLocation === 'string' && facet.installLocation
      ? resolve(facet.installLocation)
      : null;
  }
  if (rootField === 'cachePath') {
    return typeof facet.cachePath === 'string' && facet.cachePath
      ? resolve(facet.cachePath)
      : null;
  }
  if (typeof facet.sourcePath !== 'string' || !facet.sourcePath) return null;
  if (isAbsolute(facet.sourcePath)) return normalize(facet.sourcePath);
  const baseLocation =
    typeof facet.installLocation === 'string' && facet.installLocation
      ? facet.installLocation
      : marketplaceInstallLocation(marketplace);
  if (!baseLocation) return null;
  const resolved = resolve(baseLocation, facet.sourcePath);
  return isPathInside(baseLocation, resolved) ? resolved : null;
}

export class PluginComponentReadError extends Error {
  constructor(
    readonly reason: 'invalid' | 'not_found' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'PluginComponentReadError';
  }
}

export async function readPluginComponentFromDataRoot(
  dataRoot: string,
  params: CatalogPluginComponentReadParams,
  options: PluginReadStorageOptions = {},
): Promise<CatalogPluginComponentReadResult> {
  const { target, componentFile, mode } = params;
  if (
    !isSafeRelativePath(target.relativePluginDir) ||
    !componentFile ||
    !isSafeRelativePath(componentFile)
  ) {
    throw new PluginComponentReadError('invalid', 'Invalid component path.');
  }

  const cacheRead = await readDaemonPluginsCache(dataRoot);
  const cache = cacheRead.state === 'valid' ? cacheRead.cache : null;
  const knownRoots = collectTrustedPluginRoots(
    cache,
    dataRoot,
    options.bundledPluginsDir,
  );
  const targetRoot = resolveComponentTargetRoot(target, cache, dataRoot);
  if (targetRoot === null) {
    throw new PluginComponentReadError('invalid', 'Invalid install location.');
  }
  const isTrusted = knownRoots.some((root) => isPathInside(root, targetRoot));
  if (!isTrusted) {
    throw new PluginComponentReadError('invalid', 'Invalid install location.');
  }

  const pluginDir = target.relativePluginDir
    ? resolve(targetRoot, target.relativePluginDir)
    : targetRoot;
  if (!isPathInside(targetRoot, pluginDir)) {
    throw new PluginComponentReadError('invalid', 'Invalid plugin path.');
  }

  const filePath = resolve(pluginDir, componentFile);
  if (!isPathInside(pluginDir, filePath)) {
    throw new PluginComponentReadError('invalid', 'Invalid component path.');
  }

  // Anchor containment at the outermost trusted root covering both the target
  // root and the resolved file path so any symlinked ancestor between the
  // trusted root and the file is refused. Never fall back to `pluginDir`.
  let containmentRoot: string | null = null;
  for (const root of knownRoots) {
    if (
      isPathInside(root, targetRoot) &&
      isPathInside(root, filePath) &&
      (containmentRoot === null || isPathInside(root, containmentRoot))
    ) {
      containmentRoot = root;
    }
  }
  if (containmentRoot === null) {
    throw new PluginComponentReadError('invalid', 'Invalid component path.');
  }

  const limit =
    mode === 'catalog-checkout'
      ? CATALOG_CHECKOUT_READ_LIMIT
      : DEFAULT_COMPONENT_READ_LIMIT;

  try {
    return await withContainedFile(
      containmentRoot,
      filePath,
      async (handle) => {
        const bytes = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(
            bytes,
            length,
            bytes.length - length,
            length,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        const truncated = length > limit;
        const raw = new TextDecoder().decode(
          bytes.subarray(0, Math.min(length, limit)),
          { stream: truncated },
        );
        const parsed =
          mode === 'catalog-checkout'
            ? parseCatalogFrontmatterAndBody(raw)
            : parseFrontmatterAndBody(raw);
        // The front matter budget is wider than the contract's. Decline, and
        // the desktop host reads the file itself.
        if (
          !Object.values(parsed.frontmatter).every(isBoundedCanopyJsonValue)
        ) {
          throw new PluginComponentReadError(
            'unavailable',
            'The component file could not be read.',
          );
        }
        return {
          frontmatter: parsed.frontmatter,
          body: parsed.body,
          ...(truncated ? { truncated: true as const } : {}),
        };
      },
    );
  } catch (error) {
    if (error instanceof ContainedPathRefusedError) {
      throw new PluginComponentReadError('invalid', 'Invalid component path.');
    }
    if (isErrnoCode(error, 'ENOENT')) {
      throw new PluginComponentReadError(
        'not_found',
        'Component file not found.',
      );
    }
    throw new PluginComponentReadError(
      'unavailable',
      'The component file could not be read.',
    );
  }
}

// ---- Manifest Preview ----

async function readCheckoutReadmePreview(
  checkout: string,
  sourcePath: string,
): Promise<CatalogPluginManifestPreviewResult> {
  if (!isAbsolute(checkout) || !sourcePath) {
    return { ok: false, reason: 'unsupported_source' };
  }
  try {
    const limit = PLUGIN_MANIFEST_PREVIEW_README_MAX_LENGTH;
    const readme = await withContainedFile(
      checkout,
      resolve(checkout, sourcePath, 'README.md'),
      async (file) => {
        const bytes = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(
            bytes,
            length,
            bytes.length - length,
            length,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        const truncated = length > limit;
        const raw = new TextDecoder().decode(
          bytes.subarray(0, Math.min(length, limit)),
          { stream: truncated },
        );
        const match = FRONT_MATTER_PATTERN.exec(raw);
        const body = match
          ? raw.slice(match[0].length).replace(/^\r?\n/, '')
          : raw;
        return { body, ...(truncated ? { truncated: true } : {}) };
      },
    );
    return {
      ok: true,
      preview: {
        skills: [],
        commands: [],
        agents: [],
        hooks: false,
        mcpServers: false,
        mcpServerNames: [],
        readme,
      },
    };
  } catch {
    return { ok: false, reason: 'unsupported_source' };
  }
}

function isNamedValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}

export async function previewPluginManifestFromDataRoot(
  dataRoot: string,
  params: CatalogPluginManifestPreviewParams,
): Promise<CatalogPluginManifestPreviewResult> {
  const cacheRead = await readDaemonPluginsCache(dataRoot);
  if (cacheRead.state === 'legacy') {
    return { ok: false, reason: 'unavailable' };
  }
  if (cacheRead.state === 'absent') {
    return { ok: false, reason: 'not_found' };
  }
  const marketplace = cacheRead.cache.marketplaces.find(
    (candidate) => candidate.id === params.marketplaceId,
  );
  const plugin = marketplace?.plugins.find(
    (candidate) => candidate.name === params.pluginName,
  );
  if (!marketplace || !plugin) {
    return { ok: false, reason: 'not_found' };
  }
  const externalSource = isRecord(plugin.externalSource)
    ? plugin.externalSource
    : null;
  if (!externalSource) {
    // CAN-10045: the checkout is at whatever commit it was added at, never a
    // pinned one, so a preview at a commit is refused, never read at HEAD.
    if (params.revision !== undefined) {
      return { ok: false, reason: 'unsupported_source' };
    }
    const hasClaudeFacet =
      isRecord(plugin.facets) && isRecord(plugin.facets.claude);
    const providerKey = hasClaudeFacet ? 'claude' : 'codex';
    const status =
      isRecord(marketplace.providerStatus) &&
      isRecord(marketplace.providerStatus[providerKey])
        ? marketplace.providerStatus[providerKey]
        : null;
    const checkout =
      status &&
      status.state === 'valid' &&
      typeof status.installLocation === 'string' &&
      status.installLocation
        ? status.installLocation
        : marketplaceInstallLocation(marketplace);
    return readCheckoutReadmePreview(checkout, plugin.sourcePath);
  }
  const url =
    typeof externalSource.url === 'string' ? externalSource.url : undefined;
  const repo = url ? parseGitHubRepoString(url) : null;
  if (
    !repo ||
    ('ref' in externalSource && isNamedValue(externalSource.ref)) ||
    ('path' in externalSource && isNamedValue(externalSource.path))
  ) {
    return { ok: false, reason: 'unsupported_source' };
  }
  // Remote GitHub manifest previews stay gated by the desktop host's egress policy.
  return { ok: false, reason: 'unavailable', remotePreviewRequired: true };
}

// ---- Skills & Collections Readers (Read-Only) ----

interface StoredSkillSummary {
  readonly name: string;
  readonly sourceId: string;
  readonly description: string;
  readonly source: string;
  readonly builtIn?: boolean;
  readonly shareableSource?: ShareablePluginSource;
}

/**
 * Matches `getSkillSourceDirectoryName` in `@canopy/execution-engine/node/skills/paths`:
 * non-Windows platforms preserve logical source IDs such as `github:owner:repo`
 * verbatim; Windows percent-encodes reserved characters and trailing dots/spaces.
 */
function skillSourceDirName(
  sourceId: string,
  platform: 'darwin' | 'linux' | 'win32' | null = null,
): string | null {
  if (!sourceId || sourceId === '.' || sourceId === '..') return null;
  if (
    sourceId.includes('\0') ||
    sourceId.includes('/') ||
    sourceId.includes('\\')
  ) {
    return null;
  }
  if (platform !== 'win32') return sourceId;
  const escaped = Array.from(sourceId, (character) => {
    const codePoint = character.charCodeAt(0);
    return codePoint < 32 || '%<>:"/\\|?*'.includes(character)
      ? `%${codePoint.toString(16).toUpperCase().padStart(2, '0')}`
      : character;
  }).join('');
  return escaped.replace(/[. ]+$/, (value) =>
    Array.from(
      value,
      (character) =>
        `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ).join(''),
  );
}

const SKILLS_LOCK_READ_VERSION = 2;

function isReadableSkillLockEntry(
  value: unknown,
): value is Record<string, unknown> & { source: string } {
  return (
    isRecord(value) &&
    typeof value.source === 'string' &&
    (value.sourceType === 'github' ||
      value.sourceType === 'local' ||
      value.sourceType === 'url')
  );
}

function parseSkillLockKey(key: string): {
  sourceId: string;
  skillName: string;
} {
  const slash = key.lastIndexOf('/');
  if (slash === -1) return { sourceId: CUSTOM_SKILL_SOURCE_ID, skillName: key };
  return {
    sourceId: key.slice(0, slash),
    skillName: key.slice(slash + 1),
  };
}

function deriveSkillShareableSource(
  sourceId: string,
  entry: Record<string, unknown>,
): ShareablePluginSource | undefined {
  if (sourceId === BUILTIN_SKILL_SOURCE_ID) {
    return { type: 'builtin', id: 'app' };
  }
  if (sourceId === CUSTOM_SKILL_SOURCE_ID) return undefined;
  // Same rule as Electron main's skill list: only a `github` entry is
  // shareable, and its repo comes from `sourceUrl`.
  if (entry.sourceType !== 'github') return undefined;
  const sourceUrl = typeof entry.sourceUrl === 'string' ? entry.sourceUrl : '';
  const repo = parseGitHubRepoString(sourceUrl);
  if (repo) return { type: 'github', repo };
  return undefined;
}

async function readContainedSkillDescription(
  rootDir: string,
  skillDir: string,
): Promise<string | null> {
  const skillMdPath = join(skillDir, 'SKILL.md');
  if (!isPathInside(rootDir, skillMdPath)) return null;
  try {
    return await withContainedFile(rootDir, skillMdPath, async (handle) => {
      const bytes = Buffer.alloc(SKILL_DESCRIPTION_READ_LIMIT);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          length,
          bytes.length - length,
          length,
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const raw = new TextDecoder().decode(bytes.subarray(0, length), {
        stream: length === bytes.length,
      });
      return extractSkillDescriptionFromFrontmatter(raw);
    });
  } catch {
    return null;
  }
}

async function scanDirectorySkills(
  dir: string,
  sourceId: string,
  sourceLabel: string,
  extra: {
    readonly builtIn?: boolean;
    readonly shareableSource?: ShareablePluginSource;
  },
): Promise<StoredSkillSummary[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: StoredSkillSummary[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory()) continue;
    const skillDir = join(dir, entry.name);
    const description = await readContainedSkillDescription(dir, skillDir);
    if (description === null) continue;
    results.push({
      name: entry.name,
      sourceId,
      description,
      source: sourceLabel,
      ...(extra.builtIn ? { builtIn: true } : {}),
      ...(extra.shareableSource
        ? { shareableSource: extra.shareableSource }
        : {}),
    });
  }
  return results;
}

async function readDaemonInstalledSkills(
  dataRoot: string,
  options: PluginReadStorageOptions = {},
): Promise<StoredSkillSummary[]> {
  const skillsRoot = join(dataRoot, 'skills');
  const platform = options.platform ?? null;
  const brandDisplayName = options.brandDisplayName ?? 'Canopy';
  const results: StoredSkillSummary[] = [];

  // 1. Lock-backed installed skills (do not return early if lock is absent).
  // Migration/recovery remains host-owned. Decline an unreadable or non-v2
  // lock instead of accepting an incomplete catalog or writing from a read.
  let lock: unknown;
  try {
    lock = JSON.parse(
      await readFile(join(skillsRoot, 'skills-lock.json'), 'utf8'),
    );
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      throw new PluginCatalogUnavailableError(
        'Skills lock requires host recovery.',
      );
    }
  }
  if (
    lock !== undefined &&
    (!isRecord(lock) ||
      lock.version !== SKILLS_LOCK_READ_VERSION ||
      !isRecord(lock.skills))
  ) {
    throw new PluginCatalogUnavailableError(
      'Skills lock requires host recovery.',
    );
  }
  if (
    isRecord(lock) &&
    lock.version === SKILLS_LOCK_READ_VERSION &&
    isRecord(lock.skills)
  ) {
    for (const [key, entry] of Object.entries(lock.skills)) {
      if (!isReadableSkillLockEntry(entry)) continue;
      const { sourceId, skillName } = parseSkillLockKey(key);
      const sourceDirSegment = skillSourceDirName(sourceId, platform);
      if (
        !sourceDirSegment ||
        !skillName ||
        skillName === '.' ||
        skillName === '..' ||
        skillName.includes('/') ||
        skillName.includes('\\') ||
        skillName.includes('\0')
      ) {
        continue;
      }
      const skillDir = join(skillsRoot, sourceDirSegment, skillName);
      if (!isPathInside(skillsRoot, skillDir)) continue;
      if (!(await fileExists(skillDir))) continue;
      const shareableSource = deriveSkillShareableSource(sourceId, entry);
      const description =
        (await readContainedSkillDescription(skillsRoot, skillDir)) ?? '';
      results.push({
        name: skillName,
        sourceId,
        description,
        source: typeof entry.source === 'string' ? entry.source : sourceId,
        ...(sourceId === BUILTIN_SKILL_SOURCE_ID ? { builtIn: true } : {}),
        ...(shareableSource ? { shareableSource } : {}),
      });
    }
  }

  // 2. Bundled built-in skills from staged/bundled resources directory.
  if (options.bundledSkillsDir) {
    const builtInSkills = await scanDirectorySkills(
      options.bundledSkillsDir,
      BUILTIN_SKILL_SOURCE_ID,
      `${brandDisplayName} (built-in)`,
      { builtIn: true, shareableSource: { type: 'builtin', id: 'app' } },
    );
    results.push(...builtInSkills);
  }

  // 3. User-authored custom skills under `${dataRoot}/skills/<customDir>/`.
  const customDirSegment = skillSourceDirName(CUSTOM_SKILL_SOURCE_ID, platform);
  if (customDirSegment) {
    const customSkills = await scanDirectorySkills(
      join(skillsRoot, customDirSegment),
      CUSTOM_SKILL_SOURCE_ID,
      `${brandDisplayName} (custom)`,
      {},
    );
    results.push(...customSkills);
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

// ---- Portable Ref Resolution ----

function buildRefDisplay(ref: ShareablePluginRef): {
  title: string;
  subtitle: string;
} {
  if (ref.type === 'skill') {
    const subtitle =
      ref.source.type === 'builtin' ? 'Built-in' : ref.source.repo;
    return { title: ref.skill_name, subtitle };
  }
  const subtitle =
    ref.marketplace.type === 'builtin'
      ? 'Built-in'
      : ref.marketplace.type === 'codex-builtin'
        ? ref.marketplace.id
        : ref.marketplace.repo;
  return { title: ref.plugin_name, subtitle };
}

function sourceKeysEqual(
  left: ShareablePluginSource | undefined,
  right: ShareablePluginSource,
): boolean {
  if (!left) return false;
  try {
    return (
      JSON.stringify(normalizeShareableSource(left)) ===
      JSON.stringify(normalizeShareableSource(right))
    );
  } catch {
    return false;
  }
}

function hasNativeCodexFacet(plugin: Record<string, unknown>): boolean {
  if (!isRecord(plugin.facets) || !isRecord(plugin.facets.codex)) return false;
  return (
    plugin.facets.codex.provider === 'codex' &&
    plugin.facets.codex.mode === 'native'
  );
}

type PortableMatch =
  | {
      readonly matchState: 'matched';
      readonly ref: ShareablePluginRef;
      readonly catalogKey: string;
      readonly selection:
        | {
            readonly kind: 'skill';
            readonly sourceId: string;
            readonly skillName: string;
          }
        | {
            readonly kind: 'plugin';
            readonly marketplaceId: string;
            readonly pluginName: string;
          };
    }
  | {
      readonly matchState: 'unmatched';
      readonly ref: ShareablePluginRef;
      readonly displayName: string;
      readonly displaySource: string;
    };

async function matchPortableRef(
  ref: ShareablePluginRef,
  catalog: {
    readonly skills: readonly StoredSkillSummary[];
    readonly marketplaces: CatalogPluginsCache['marketplaces'];
  },
  providerType?: string,
): Promise<PortableMatch> {
  const unmatched = (): PortableMatch => {
    const display = buildRefDisplay(ref);
    return {
      matchState: 'unmatched',
      ref,
      displayName: display.title,
      displaySource: display.subtitle,
    };
  };

  if (ref.type === 'skill') {
    const targetName = ref.skill_name.trim().toLowerCase();
    for (const skill of catalog.skills) {
      if (skill.name.trim().toLowerCase() !== targetName) continue;
      if (!sourceKeysEqual(skill.shareableSource, ref.source)) continue;
      return {
        matchState: 'matched',
        ref,
        catalogKey: `${skill.sourceId}/${skill.name}`,
        selection: {
          kind: 'skill',
          sourceId: skill.sourceId,
          skillName: skill.name,
        },
      };
    }
    return unmatched();
  }

  if (ref.type === 'codex_plugin') {
    const targetName = ref.plugin_name.trim().toLowerCase();
    for (const marketplace of codexRefMarketplaces(
      ref.marketplace.id,
      catalog.marketplaces,
    )) {
      const plugin = marketplace.plugins.find(
        (entry) => entry.name.trim().toLowerCase() === targetName,
      );
      if (!plugin) continue;
      return {
        matchState: 'matched',
        ref,
        catalogKey: `${marketplace.id}/${plugin.name}`,
        selection: {
          kind: 'plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        },
      };
    }
    return unmatched();
  }

  // `plugin` or `claude_plugin`: the row listed under the shared name, or,
  // for an older share, the one that calls itself that (CAN-10001).

  if (ref.type === 'plugin' && providerType === 'codex') {
    const targetRepo =
      ref.marketplace.type === 'github'
        ? parseGitHubRepoString(ref.marketplace.repo)
        : null;
    const marketplace =
      ref.marketplace.type === 'builtin'
        ? catalog.marketplaces.find(
            (candidate) =>
              candidate.id === BUILTIN_PLUGIN_MARKETPLACE_ID ||
              candidate.builtIn === true,
          )
        : targetRepo
          ? catalog.marketplaces.find(
              (candidate) =>
                parseGitHubRepoString(candidate.sourceUrl) === targetRepo,
            )
          : undefined;
    // Among its Codex rows only, as main's matcher reads it.
    const plugin =
      marketplace &&
      sharedPluginRow(
        marketplace.plugins.filter(
          (row) => isRecord(row.facets) && isRecord(row.facets.codex),
        ),
        ref.plugin_name,
      );
    if (marketplace && plugin) {
      return {
        matchState: 'matched',
        ref,
        catalogKey: `${marketplace.id}/${plugin.name}`,
        selection: {
          kind: 'plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        },
      };
    }
  }

  if (ref.marketplace.type === 'builtin') {
    for (const marketplace of catalog.marketplaces) {
      if (
        marketplace.id !== BUILTIN_PLUGIN_MARKETPLACE_ID &&
        marketplace.builtIn !== true
      ) {
        continue;
      }
      const plugin = sharedPluginRow(marketplace.plugins, ref.plugin_name);
      if (!plugin) continue;
      return {
        matchState: 'matched',
        ref,
        catalogKey: `${BUILTIN_PLUGIN_MARKETPLACE_ID}/${plugin.name}`,
        selection: {
          kind: 'plugin',
          marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
          pluginName: plugin.name,
        },
      };
    }
    return unmatched();
  }

  const targetRepo = parseGitHubRepoString(ref.marketplace.repo);
  if (!targetRepo) return unmatched();

  for (const marketplace of catalog.marketplaces) {
    if (parseGitHubRepoString(marketplace.sourceUrl) !== targetRepo) continue;
    const plugin = sharedPluginRow(marketplace.plugins, ref.plugin_name);
    if (!plugin) continue;
    if (plugin.externalSource) {
      const cachePath =
        typeof plugin.cachePath === 'string' ? plugin.cachePath : '';
      const hasCached = cachePath ? await fileExists(cachePath) : false;
      if (!hasCached && !hasNativeCodexFacet(plugin)) continue;
    }
    return {
      matchState: 'matched',
      ref,
      catalogKey: `${marketplace.id}/${plugin.name}`,
      selection: {
        kind: 'plugin',
        marketplaceId: marketplace.id,
        pluginName: plugin.name,
      },
    };
  }
  return unmatched();
}

export async function resolvePortableRefsFromDataRoot(
  dataRoot: string,
  params: CatalogPluginPortableRefsResolveParams,
  options: PluginReadStorageOptions = {},
): Promise<CatalogPluginPortableRefsResolveResult> {
  const [skills, cacheRead] = await Promise.all([
    readDaemonInstalledSkills(dataRoot, options),
    readDaemonPluginsCache(dataRoot),
  ]);
  const marketplaces =
    cacheRead.state === 'valid' ? cacheRead.cache.marketplaces : [];
  const catalog = { skills, marketplaces };

  const selections: CatalogPluginPortableRefsResolveResult['selections'] = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  const unresolved: CatalogPluginPortableRefsResolveResult['unresolved'] = [];
  const seen = new Set<string>();

  for (const rawRef of params.refs) {
    let ref: ShareablePluginRef;
    let key: string;
    try {
      ref = normalizeShareablePluginRef(rawRef);
      key = getShareablePluginRefKey(ref);
    } catch {
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const match = await matchPortableRef(ref, catalog, params.providerType);
    if (match.matchState === 'unmatched') {
      unresolved.push({
        ref: match.ref,
        displayName: match.displayName,
        displaySource: match.displaySource,
      });
    } else if (match.selection.kind === 'skill') {
      selections.skillRefs.push({
        sourceId: match.selection.sourceId,
        skillName: match.selection.skillName,
      });
    } else {
      selections.pluginRefs.push({
        marketplaceId: match.selection.marketplaceId,
        pluginName: match.selection.pluginName,
      });
    }
  }
  return { selections, unresolved };
}

/** The one share-reference builder, with the daemon's GitHub parser. */
function computePortablePluginRef(
  plugin: CatalogPluginsCache['marketplaces'][number]['plugins'][number],
  marketplace: CatalogPluginsCache['marketplaces'][number],
): CatalogShareablePluginRef | null {
  return (
    buildShareablePluginRef(
      plugin,
      {
        id: marketplace.id,
        builtIn:
          marketplace.builtIn === true ||
          marketplace.id === BUILTIN_PLUGIN_MARKETPLACE_ID,
        sourceType: marketplace.sourceType,
        sourceUrl: marketplace.sourceUrl,
      },
      (sourceUrl) => parseGitHubRepoString(sourceUrl) ?? undefined,
    ) ?? null
  );
}

export async function resolvePortableEnableRefFromDataRoot(
  dataRoot: string,
  params: CatalogPluginPortableEnableRefResolveParams,
  options: PluginReadStorageOptions = {},
): Promise<CatalogPluginPortableEnableRefResolveResult> {
  const { enableRef } = params;
  if (enableRef.kind === 'skill') {
    const skills = await readDaemonInstalledSkills(dataRoot, options);
    const skill = skills.find(
      (candidate) =>
        candidate.sourceId === enableRef.sourceId &&
        candidate.name === enableRef.skillName,
    );
    return {
      ref: skill?.shareableSource
        ? {
            type: 'skill',
            source: skill.shareableSource,
            skill_name: skill.name,
          }
        : null,
    };
  }
  const cacheRead = await readDaemonPluginsCache(dataRoot);
  if (cacheRead.state !== 'valid') return { ref: null };
  const marketplace = cacheRead.cache.marketplaces.find(
    (candidate) => candidate.id === enableRef.marketplaceId,
  );
  const plugin = marketplace?.plugins.find(
    (candidate) => candidate.name === enableRef.pluginName,
  );
  if (!marketplace || !plugin) return { ref: null };
  return { ref: computePortablePluginRef(plugin, marketplace) };
}

// ---- Plugin Catalog List (`plugin-catalog:list`) ----

export class PluginCatalogUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginCatalogUnavailableError';
  }
}

async function readStrictJsonIndex(
  filePath: string,
  label: string,
): Promise<
  | { readonly present: false }
  | { readonly present: true; readonly data: unknown }
> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return { present: false };
    throw new PluginCatalogUnavailableError(`${label} could not be read.`);
  }
  try {
    const data: unknown = JSON.parse(raw);
    return { present: true, data };
  } catch {
    throw new PluginCatalogUnavailableError(`${label} is damaged.`);
  }
}

async function readDaemonCollectionsIndex(
  dataRoot: string,
): Promise<CatalogPluginCatalogListResult['collections']> {
  const indexPath = join(dataRoot, 'collections', 'index.json');
  const current = await readStrictJsonIndex(indexPath, 'Collections index');
  if (!current.present) {
    const legacyPath = join(dataRoot, 'bundles', 'index.json');
    const legacy = await readStrictJsonIndex(
      legacyPath,
      'Legacy collections index',
    );
    if (!legacy.present) return [];
    if (!isRecord(legacy.data) || !Array.isArray(legacy.data.bundles)) {
      throw new PluginCatalogUnavailableError(
        'Legacy collections index is damaged.',
      );
    }
    return legacy.data.bundles.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== 'string') return [];
      return [
        {
          id: entry.id,
          name: typeof entry.name === 'string' ? entry.name : entry.id,
          description:
            typeof entry.description === 'string' ? entry.description : '',
          skillCount:
            typeof entry.skillCount === 'number' && entry.skillCount >= 0
              ? entry.skillCount
              : 0,
          pluginCount:
            typeof entry.pluginCount === 'number' && entry.pluginCount >= 0
              ? entry.pluginCount
              : 0,
          mcpServerCount:
            typeof entry.mcpServerCount === 'number' &&
            entry.mcpServerCount >= 0
              ? entry.mcpServerCount
              : 0,
        },
      ];
    });
  }
  if (!isRecord(current.data) || !Array.isArray(current.data.collections)) {
    throw new PluginCatalogUnavailableError('Collections index is damaged.');
  }
  return current.data.collections.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string') return [];
    return [
      {
        id: entry.id,
        name: typeof entry.name === 'string' ? entry.name : entry.id,
        description:
          typeof entry.description === 'string' ? entry.description : '',
        skillCount:
          typeof entry.skillCount === 'number' && entry.skillCount >= 0
            ? entry.skillCount
            : 0,
        pluginCount:
          typeof entry.pluginCount === 'number' && entry.pluginCount >= 0
            ? entry.pluginCount
            : 0,
        mcpServerCount:
          typeof entry.mcpServerCount === 'number' && entry.mcpServerCount >= 0
            ? entry.mcpServerCount
            : 0,
      },
    ];
  });
}

/** The device MCP index's enabled configs and every server it lists (read-only). */
export async function readDaemonMcpServersIndex(dataRoot: string): Promise<{
  readonly rows: CatalogPluginCatalogListResult['mcpServers'];
  readonly serverIds: string[];
}> {
  const raw = await readJsonFileIfExists(
    join(dataRoot, 'mcp-servers', 'index.json'),
  );
  if (!isRecord(raw) || !Array.isArray(raw.servers)) {
    return { rows: [], serverIds: [] };
  }
  const rows: CatalogPluginCatalogListResult['mcpServers'] = [];
  const serverIds: string[] = [];
  for (const entry of raw.servers) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.name !== 'string' ||
      typeof entry.description !== 'string' ||
      (entry.type !== 'command' && entry.type !== 'http') ||
      !Array.isArray(entry.configs)
    ) {
      continue;
    }
    serverIds.push(entry.id);
    const transport: 'command' | 'http' =
      entry.type === 'command' ? 'command' : 'http';
    for (const cfg of entry.configs) {
      if (
        isRecord(cfg) &&
        typeof cfg.id === 'string' &&
        typeof cfg.name === 'string' &&
        cfg.enabled === true
      ) {
        rows.push({
          serverId: entry.id,
          configId: cfg.id,
          serverName: entry.name,
          configName: cfg.name,
          description: entry.description,
          transport,
        });
      }
    }
  }
  return { rows, serverIds };
}

export async function listPluginCatalogFromDataRoot(
  dataRoot: string,
  options: PluginReadStorageOptions = {},
): Promise<CatalogPluginCatalogListResult> {
  const [collections, skills, cacheRead, mcpIndex] = await Promise.all([
    readDaemonCollectionsIndex(dataRoot),
    readDaemonInstalledSkills(dataRoot, options),
    readDaemonPluginsCache(dataRoot),
    readDaemonMcpServersIndex(dataRoot),
  ]);
  const plugins: CatalogPluginCatalogListResult['plugins'] = [];
  if (cacheRead.state === 'valid') {
    for (const marketplace of cacheRead.cache.marketplaces) {
      for (const plugin of marketplace.plugins) {
        const providerSupport = isRecord(plugin.providerSupport)
          ? plugin.providerSupport
          : null;
        const harnessCompatibility = parseHarnessCompatibility(
          plugin.harnessCompatibility,
        );
        plugins.push({
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.name,
          name: plugin.name,
          description:
            typeof plugin.description === 'string' ? plugin.description : '',
          marketplaceName: marketplace.name,
          claudeSupported: providerSupport?.claude === 'native',
          codexSupported:
            providerSupport?.codex !== undefined &&
            providerSupport.codex !== 'none',
          ...(harnessCompatibility
            ? { harnessCompatibility: toJsonObject(harnessCompatibility) }
            : {}),
        });
      }
    }
  }
  return {
    collections,
    skills: skills.map((skill) => ({
      sourceId: skill.sourceId,
      skillName: skill.name,
      name: skill.name,
      description: skill.description,
      source: skill.source,
      ...(skill.builtIn ? { builtIn: true } : {}),
    })),
    plugins,
    mcpServers: mcpIndex.rows,
    deviceMcpServerIds: mcpIndex.serverIds,
  };
}

// ---- Recommended Plugins Inspect (`recommended-plugins:inspect`) ----

export class RecommendedPluginsNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecommendedPluginsNotFoundError';
  }
}

function isSafeSegment(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= 256 &&
    VALID_ID_SEGMENT.test(id) &&
    id !== '.' &&
    id !== '..'
  );
}

async function readCollectionSelectionMembers(
  dataRoot: string,
  collectionId: string,
): Promise<{
  readonly skills: readonly { sourceId: string; skillName: string }[];
  readonly plugins: readonly { marketplaceId: string; pluginName: string }[];
} | null> {
  if (!/^[a-f0-9-]+$/.test(collectionId)) return null;
  const current = await readJsonFileIfExists(
    join(dataRoot, 'collections', `${collectionId}.json`),
  );
  let collection =
    isRecord(current) && isRecord(current.collection)
      ? current.collection
      : null;
  if (
    !collection &&
    !(await fileExists(join(dataRoot, 'collections', 'index.json')))
  ) {
    const legacy = await readJsonFileIfExists(
      join(dataRoot, 'bundles', `${collectionId}.json`),
    );
    if (isRecord(legacy) && isRecord(legacy.bundle)) {
      collection = legacy.bundle;
    }
  }
  if (!collection) return null;
  const skills = Array.isArray(collection.skills)
    ? collection.skills.flatMap((entry) =>
        isRecord(entry) &&
        typeof entry.sourceId === 'string' &&
        typeof entry.skillName === 'string'
          ? [{ sourceId: entry.sourceId, skillName: entry.skillName }]
          : [],
      )
    : [];
  const plugins = Array.isArray(collection.plugins)
    ? collection.plugins.flatMap((entry) =>
        isRecord(entry) &&
        typeof entry.marketplaceId === 'string' &&
        typeof entry.pluginName === 'string'
          ? [
              {
                marketplaceId: entry.marketplaceId,
                pluginName: entry.pluginName,
              },
            ]
          : [],
      )
    : [];
  return { skills, plugins };
}

function normalizeSkillSourceKey(sourceId: string): string {
  return sourceId === 'builtin' ? BUILTIN_SKILL_SOURCE_ID : sourceId;
}

async function resolveRecordedWorktreeCheckoutName(
  workspaceDir: string,
  workspaceId: string,
  worktreeId: string,
): Promise<string> {
  try {
    const raw = await readFile(join(workspaceDir, 'worktrees.json'), 'utf8');
    const list = readWorktreeList({ state: 'present', raw }, workspaceId);
    if (list.authority === 'ok') {
      const matched = list.worktrees.find(
        (row) =>
          worktreeIdOfRow(row) === worktreeId ||
          worktreeStorageKeyOfRow(row) === worktreeId ||
          worktreeCheckoutNameOfRow(row) === worktreeId,
      );
      if (matched) {
        return worktreeCheckoutNameOfRow(matched);
      }
    }
  } catch {
    // Fall through to the process-installed worktree row source or worktreeId.
  }
  return worktreeCheckoutName(workspaceId, worktreeId);
}

export async function inspectRecommendedPluginsFromDataRoot(
  dataRoot: string,
  params: CatalogPluginRecommendedInspectParams,
  options: PluginReadStorageOptions = {},
): Promise<CatalogPluginRecommendedInspectResult> {
  if (!isSafeSegment(params.workspaceId) || !isSafeSegment(params.worktreeId)) {
    throw new RecommendedPluginsNotFoundError('Invalid workspace or worktree.');
  }
  if (
    params.repoId !== undefined &&
    params.repoId !== WORKSPACE_ROOT_REPO_ID &&
    !isSafeSegment(params.repoId)
  ) {
    throw new RecommendedPluginsNotFoundError('Invalid repository identifier.');
  }

  const workspaceDir = join(dataRoot, 'workspaces', params.workspaceId);
  const configRaw = await readJsonFileIfExists(
    join(workspaceDir, 'workspace.json'),
  );
  if (!isRecord(configRaw)) {
    throw new RecommendedPluginsNotFoundError(
      `Workspace ${params.workspaceId} not found.`,
    );
  }

  const checkoutRootName = worktreeCheckoutRootOfManifest(configRaw);
  const worktreesRootDir = join(workspaceDir, checkoutRootName);
  const checkoutName = await resolveRecordedWorktreeCheckoutName(
    workspaceDir,
    params.workspaceId,
    params.worktreeId,
  );
  const worktreeDir = resolve(worktreesRootDir, checkoutName);
  if (!isPathInside(worktreesRootDir, worktreeDir)) {
    throw new RecommendedPluginsNotFoundError('Invalid worktree checkout.');
  }
  let repoPath = worktreeDir;
  let scopeLabel = 'Project worktree';
  if (configRaw.type !== 'single-repo') {
    if (params.repoId && params.repoId !== WORKSPACE_ROOT_REPO_ID) {
      repoPath = join(worktreeDir, 'repos', params.repoId);
      const repos = Array.isArray(configRaw.repos) ? configRaw.repos : [];
      const foundRepo = repos.find(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && entry.id === params.repoId,
      );
      scopeLabel =
        typeof foundRepo?.name === 'string' ? foundRepo.name : params.repoId;
    } else {
      scopeLabel = 'Project root';
    }
  }

  let sourcePath = join(repoPath, 'canopy.json');
  let manifest: unknown = undefined;
  if (options.canopyJson) {
    const candidates = options.canopyJson.candidates(repoPath);
    if (candidates[0]) sourcePath = candidates[0];
    const verdict = await options.canopyJson.read(repoPath);
    if (verdict.kind === 'invalid') {
      throw new Error(verdict.message);
    }
    if (verdict.kind === 'valid') {
      sourcePath = verdict.path || sourcePath;
      manifest = verdict.file;
    }
  } else {
    manifest = await readJsonFileIfExists(sourcePath);
  }
  const rawPlugins =
    isRecord(manifest) && Array.isArray(manifest.plugins)
      ? manifest.plugins
      : [];
  const rawDependencies =
    isRecord(manifest) && Array.isArray(manifest.dependencies)
      ? manifest.dependencies
      : [];

  const seenRefs = new Set<string>();
  const recommendations: ShareablePluginRef[] = [];
  for (const candidate of rawPlugins) {
    try {
      const normalized = normalizeShareablePluginRef(candidate);
      const key = getShareablePluginRefKey(normalized);
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      recommendations.push(normalized);
    } catch {
      // Skip malformed recommendations just as canopy.json reader does.
    }
  }
  // A repository can name something longer than the contract allows. Decline,
  // and the desktop host lists its recommendations in process.
  if (
    !recommendations.every(
      (ref) => CatalogShareablePluginRefSchema.safeParse(ref).success,
    )
  ) {
    throw new Error('A recommended plugin does not fit the read contract.');
  }

  const [skills, cacheRead] = await Promise.all([
    readDaemonInstalledSkills(dataRoot, options),
    readDaemonPluginsCache(dataRoot),
  ]);
  const marketplaces =
    cacheRead.state === 'valid' ? cacheRead.cache.marketplaces : [];
  const catalog = { skills, marketplaces };

  // Expand workspace defaultPluginSelections (direct refs + collections).
  const skillKeys = new Set<string>();
  const pluginKeys = new Set<string>();
  const defaults = isRecord(configRaw.defaultPluginSelections)
    ? configRaw.defaultPluginSelections
    : null;
  if (defaults) {
    if (Array.isArray(defaults.skillRefs)) {
      for (const ref of defaults.skillRefs) {
        if (
          isRecord(ref) &&
          typeof ref.sourceId === 'string' &&
          typeof ref.skillName === 'string'
        ) {
          skillKeys.add(
            `${normalizeSkillSourceKey(ref.sourceId)}/${ref.skillName}`,
          );
        }
      }
    }
    if (Array.isArray(defaults.pluginRefs)) {
      for (const ref of defaults.pluginRefs) {
        if (
          isRecord(ref) &&
          typeof ref.marketplaceId === 'string' &&
          typeof ref.pluginName === 'string'
        ) {
          pluginKeys.add(`${ref.marketplaceId}/${ref.pluginName}`);
        }
      }
    }
    const collectionIds = new Set<string>();
    if (Array.isArray(defaults.collectionIds)) {
      for (const collectionId of defaults.collectionIds) {
        if (typeof collectionId === 'string' && collectionId) {
          collectionIds.add(collectionId);
        }
      }
    }
    if (Array.isArray(defaults.bundleIds)) {
      for (const bundleId of defaults.bundleIds) {
        if (typeof bundleId === 'string' && bundleId) {
          collectionIds.add(bundleId);
        }
      }
    }
    for (const collectionId of collectionIds) {
      const members = await readCollectionSelectionMembers(
        dataRoot,
        collectionId,
      );
      if (!members) continue;
      for (const ref of members.skills) {
        skillKeys.add(
          `${normalizeSkillSourceKey(ref.sourceId)}/${ref.skillName}`,
        );
      }
      for (const ref of members.plugins) {
        pluginKeys.add(`${ref.marketplaceId}/${ref.pluginName}`);
      }
    }
  }

  const optOutKeys = new Set<string>(
    Array.isArray(configRaw.recommendedPluginOptOutKeys)
      ? configRaw.recommendedPluginOptOutKeys.filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : [],
  );

  const items: CatalogRecommendedPluginItem[] = [];
  for (const ref of recommendations) {
    const match = await matchPortableRef(ref, catalog);
    const matched = match.matchState === 'matched';
    const selectedByDefault =
      matched &&
      (match.selection.kind === 'skill'
        ? skillKeys.has(match.catalogKey) ||
          skillKeys.has(
            `${normalizeSkillSourceKey(match.selection.sourceId)}/${match.selection.skillName}`,
          )
        : pluginKeys.has(match.catalogKey) ||
          pluginKeys.has(
            `${match.selection.marketplaceId}/${match.selection.pluginName}`,
          ));
    const display = buildRefDisplay(ref);
    const installSpec: CatalogRecommendedPluginItem['installSpec'] = matched
      ? undefined
      : ref.type === 'skill' && ref.source.type === 'github'
        ? {
            kind: 'skill',
            repo: normalizeGitHubRepoRef(ref.source.repo),
            skillName: ref.skill_name,
          }
        : (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
            ref.marketplace.type === 'github'
          ? {
              kind: 'plugin',
              repo: normalizeGitHubRepoRef(ref.marketplace.repo),
              pluginName: ref.plugin_name,
            }
          : undefined;
    const installState: CatalogRecommendedPluginItem['installState'] = matched
      ? 'installed'
      : installSpec
        ? 'installable'
        : 'unavailable';
    const action: CatalogRecommendedPluginItem['action'] = selectedByDefault
      ? 'none'
      : installState === 'installed'
        ? 'select'
        : installState === 'installable'
          ? 'install-and-select'
          : 'none';
    const key = getShareablePluginRefKey(ref);
    items.push({
      key,
      kind: ref.type,
      displayName: display.title,
      displaySource: display.subtitle,
      ref,
      installed: matched,
      selectedByDefault,
      optedOut: optOutKeys.has(key),
      installState,
      action,
      ...(installSpec ? { installSpec } : {}),
      ...(installState === 'unavailable'
        ? {
            unavailableReason:
              'This recommendation cannot be installed automatically.',
          }
        : {}),
    });
  }

  const promptItems = items.filter(
    (item) =>
      !item.selectedByDefault &&
      !item.optedOut &&
      (item.installState === 'installed' ||
        item.installState === 'installable'),
  );

  const sourceFileName = basename(sourcePath) || 'canopy.json';
  return {
    workspaceId: params.workspaceId,
    worktreeId: params.worktreeId,
    ...(params.repoId ? { repoId: params.repoId } : {}),
    scopeLabel,
    sourceFileName,
    items,
    promptItems,
    requirements: [],
    ...(rawDependencies.length > 0 ? { hasEnvironmentDependencies: true } : {}),
  };
}
