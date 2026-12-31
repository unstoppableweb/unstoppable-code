import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  manifestSourceUrl,
  parseInstallSource,
  type Revision,
} from '@canopy/core-runtime/node/catalog/plugin-write-security';
import type {
  AnyPluginsCache,
  MarketplaceInfo,
  MarketplaceManifest,
  MarketplaceProviderStatus,
  PluginInfo,
  PluginProvider,
  PluginProviderFacet,
  PluginManifest,
} from '../../types/plugins';
import {
  normalizeGitHubRepoRef,
  parseGitHubSource,
  recordedClaudeEntryName,
} from '../../plugin-refs';
import { isPathInside } from '../lib/path-safety';
import type { PluginCacheIndex } from './catalog-read-health';
import {
  stripPluginSourceCredentials,
  matchPluginSources,
} from './plugin-copy';
import { scanPluginDetails, readPluginJson } from './plugin-scanner';

export interface ClaudeEntryIdentity {
  marketplaceId: string;
  entryName: string;
  sourceUrl?: string;
  /** Present only for `{"source":"git-subdir"}` entries. */
  gitSubdir?: Revision | 'invalid';
  /** The `ref`/`sha` a whole-repository entry pins (CAN-10002). */
  pinned?: Revision | 'invalid';
}

export function claudeManifestIdentities(
  marketplaceId: string,
  manifest: { plugins?: unknown } | null,
): ClaudeEntryIdentity[] {
  const entries: unknown[] = Array.isArray(manifest?.plugins)
    ? manifest.plugins
    : [];
  return entries.flatMap((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      entry.name.length === 0
    )
      return [];
    const source = parseInstallSource(entry.source);
    return source === undefined
      ? []
      : [
          {
            marketplaceId,
            entryName: entry.name,
            ...source,
          },
        ];
  });
}

export interface ClaudeEntryIdentityLookup {
  entries: readonly ClaudeEntryIdentity[];
  joinedKeyOwners: ReadonlyMap<string, ClaudeEntryIdentity | undefined>;
  legacyOwnershipKnown: boolean;
}

export function indexClaudeEntryIdentities(
  entries: readonly ClaudeEntryIdentity[],
): ClaudeEntryIdentityLookup {
  const joinedKeyOwners = new Map<string, ClaudeEntryIdentity | undefined>();
  for (const entry of entries) {
    const key = cacheKey(entry.marketplaceId, entry.entryName);
    if (!joinedKeyOwners.has(key)) {
      joinedKeyOwners.set(key, entry);
      continue;
    }
    const owner = joinedKeyOwners.get(key);
    if (
      !owner ||
      owner.marketplaceId !== entry.marketplaceId ||
      owner.entryName !== entry.entryName
    )
      joinedKeyOwners.set(key, undefined);
  }
  return { entries, joinedKeyOwners, legacyOwnershipKnown: true };
}

export function registeredClaudeIdentities(
  manifests: readonly ({ id: string; entries: ClaudeEntryIdentity[] } | null)[],
  cache: AnyPluginsCache | null,
  complete: boolean,
): ClaudeEntryIdentityLookup {
  // An unreadable registry or registration could own any legacy key.
  let legacyOwnershipKnown =
    complete && manifests.every((registration) => registration !== null);
  const normalized = manifests.flatMap((registration) => {
    if (!registration) return [];
    const owners = (cache?.version === 2 ? cache.marketplaces : []).filter(
      (candidate) =>
        candidate.id === registration.id ||
        candidate.providerStatus.claude.marketplaceName === registration.id,
    );
    // Unresolved registration mappings defer removal, not unrelated legacy
    // operations. Checked per registration: an empty or local-only manifest
    // still hides which legacy keys it once owned.
    if (owners.length !== 1) legacyOwnershipKnown = false;
    return registration.entries.flatMap((entry) =>
      owners.length
        ? owners.map((owner) => ({ ...entry, marketplaceId: owner.id }))
        : [entry],
    );
  });
  // Recorded catalog tuples can reveal collisions even after a provider disappears.
  const recorded = (cache?.version === 2 ? cache.marketplaces : []).flatMap(
    (marketplace) =>
      marketplace.plugins.flatMap((plugin): ClaudeEntryIdentity[] => {
        const entryName = recordedClaudeEntryName(plugin);
        return plugin.facets.claude && entryName !== undefined
          ? [{ marketplaceId: marketplace.id, entryName }]
          : [];
      }),
  );
  return {
    ...indexClaudeEntryIdentities([...normalized, ...recorded]),
    legacyOwnershipKnown,
  };
}

export interface ResolvedClaudeEntryIdentity {
  entryName: string;
  bindingOwned: boolean;
}

/** The recorded entry name, else the requested literal name, as on develop. */
export function resolveClaudeEntryIdentity(
  identities: ClaudeEntryIdentityLookup,
  marketplaceId: string,
  input: { entryName?: string; requestedName?: string },
  index: PluginCacheIndex,
): ResolvedClaudeEntryIdentity | undefined {
  const entryName = input.entryName ?? input.requestedName;
  if (entryName === undefined) return undefined;
  const key = cacheKey(marketplaceId, entryName);
  const recorded = index.entries[key]?.provenance?.marketplaceEntryName;
  if (recorded !== undefined)
    return { entryName, bindingOwned: recorded === entryName };
  // Joined keys do not encode tuple boundaries. Keep known collisions unclaimed.
  const owner = identities.joinedKeyOwners.get(key);
  const conflicting =
    identities.joinedKeyOwners.has(key) &&
    (!owner ||
      owner.marketplaceId !== marketplaceId ||
      owner.entryName !== entryName);
  return { entryName, bindingOwned: !conflicting };
}
/**
 * Read-side identity for damaged-index recovery and metadata-only history. A
 * row without a recorded entry matches its source to one manifest entry, as
 * develop's recovery did, and only while that entry's slot is empty or holds
 * the row's copy.
 */
function resolveSourceClaudeEntryIdentity(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  marketplaceId: string,
  plugin: PluginInfo,
): ResolvedClaudeEntryIdentity | undefined {
  const facet = plugin.facets.claude;
  if (!facet) return undefined;
  const recorded = recordedClaudeEntryName(plugin);
  if (recorded !== undefined)
    return resolveClaudeEntryIdentity(
      identities,
      marketplaceId,
      { entryName: recorded },
      index,
    );
  const provenance = facet.provenance ?? plugin.provenance;
  // Catalog reads redact provenance URLs; prefer lossless or raw source text.
  const lossless =
    provenance?.sourceIdentityComplete === true
      ? provenance.sourceUrl
      : undefined;
  const raw = lossless ?? (facet.externalSource?.url || undefined);
  const sourceUrl = raw ?? provenance?.sourceUrl;
  if (!sourceUrl) return undefined;
  const compared = identities.entries
    .filter((entry) => entry.marketplaceId === marketplaceId)
    .map((entry) => ({
      entry,
      match:
        entry.sourceUrl === undefined
          ? 'different'
          : matchPluginSources(sourceUrl, entry.sourceUrl, raw !== undefined),
    }));
  const exact = compared.filter(({ match }) => match === 'exact');
  const matches =
    exact.length > 0
      ? exact
      : compared.filter(({ match }) => match === 'alias');
  const names = new Set(matches.map(({ entry }) => entry.entryName));
  if (names.size !== 1) return undefined;
  const entryName = matches[0].entry.entryName;
  const holdsCopy = (
    binding: PluginCacheIndex['entries'][string] | undefined,
  ): boolean =>
    !!binding &&
    (binding.cachePath === facet.cachePath ||
      binding.cachePath === plugin.cachePath);
  const slot = index.entries[cacheKey(marketplaceId, entryName)];
  // A copy still bound under another key already has its owner there.
  if (
    slot
      ? !holdsCopy(slot)
      : Object.entries(index.entries).some(
          ([key, binding]) =>
            key.startsWith(`${marketplaceId}/`) && holdsCopy(binding),
        )
  )
    return undefined;
  return resolveClaudeEntryIdentity(
    identities,
    marketplaceId,
    { entryName },
    index,
  );
}

export function cacheKey(marketplaceId: string, pluginName: string): string {
  return `${marketplaceId}/${pluginName}`;
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export const LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME = 'canopy-chat-plugins';
export function isLegacyCodexChatPluginMarketplace(marketplace: {
  id?: string;
  name?: string;
  sourceUrl?: string;
  providerStatus?: { codex?: { marketplaceName?: string } };
}): boolean {
  return (
    marketplace.id === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.name === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.sourceUrl === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.providerStatus?.codex?.marketplaceName ===
      LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME
  );
}

export function normalizeMarketplaceSourceUrl(
  sourceUrl: string | undefined,
): string {
  if (!sourceUrl) {
    return '';
  }
  const parsed = parseGitHubSource(sourceUrl);
  if (!parsed) {
    return sourceUrl.trim();
  }
  try {
    return `https://github.com/${normalizeGitHubRepoRef(
      `${parsed.owner}/${parsed.repo}`,
    )}`;
  } catch {
    return sourceUrl.trim();
  }
}

export function normalizeMarketplaceId(source: string): string {
  const parsed = parseGitHubSource(source);
  if (!parsed) {
    return source.trim();
  }
  try {
    return normalizeGitHubRepoRef(`${parsed.owner}/${parsed.repo}`);
  } catch {
    return `${parsed.owner}/${parsed.repo}`;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeMarketplaceSourceType(
  sourceType: string | undefined,
  sourceUrl: string,
): string {
  if (sourceType === 'codex') {
    return 'codex';
  }
  if (parseGitHubSource(sourceUrl)) {
    return 'github';
  }
  return sourceType ?? 'github';
}
export function isPersistedCodexScanOnlyMarketplace(
  marketplace: MarketplaceInfo,
): boolean {
  return (
    marketplace.sourceType === 'codex' ||
    marketplace.providerStatus.claude.error ===
      'Marketplace is available only through Codex.'
  );
}

export function providerStatus(
  provider: PluginProvider,
  input: Partial<MarketplaceProviderStatus>,
): MarketplaceProviderStatus {
  const accepted = input.accepted === true;
  const pluginCount = input.pluginCount ?? 0;
  return {
    provider,
    state: accepted && pluginCount > 0 ? 'valid' : 'invalid',
    accepted,
    pluginCount,
    lastCheckedAt: input.lastCheckedAt ?? nowIso(),
    error: input.error,
    marketplaceName: input.marketplaceName,
    marketplacePath: input.marketplacePath,
    installLocation: input.installLocation,
    structurallyInvalidAtRevision: input.structurallyInvalidAtRevision,
  };
}

export function manifestText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function manifestAuthor(value: unknown): string | undefined {
  return typeof value === 'string'
    ? value
    : isRecord(value)
      ? manifestText(value.name)
      : undefined;
}

export function priorClaudeInstallationOwners(
  marketplaceId: string,
  previousMarketplaces: readonly MarketplaceInfo[],
  identities: ClaudeEntryIdentityLookup,
  cacheIndex: PluginCacheIndex,
): ReadonlyMap<string, PluginInfo | undefined> {
  // Resolve installation owners once per scan, not for every uninstalled entry.
  const owners = new Map<string, PluginInfo | undefined>();
  for (const marketplace of previousMarketplaces) {
    if (marketplace.id !== marketplaceId) continue;
    for (const plugin of marketplace.plugins) {
      // Uninstalled rows cannot own history or make installation ownership ambiguous.
      if (
        !plugin.facets.claude ||
        (plugin.facets.claude.provenance?.sourceUrl === undefined &&
          plugin.provenance?.sourceUrl === undefined)
      )
        continue;
      const identity = resolveSourceClaudeEntryIdentity(
        identities,
        cacheIndex,
        marketplaceId,
        plugin,
      );
      if (identity)
        owners.set(
          identity.entryName,
          owners.has(identity.entryName) ? undefined : plugin,
        );
    }
  }
  return owners;
}

export async function readClaudePluginFacet(args: {
  marketplaceId: string;
  marketplaceInstallDir: string;
  pluginEntry: MarketplaceManifest['plugins'][number];
  cacheIndex: PluginCacheIndex;
  identities: ClaudeEntryIdentityLookup;
  priorInstallationOwners: ReadonlyMap<string, PluginInfo | undefined>;
}): Promise<PluginProviderFacet | null> {
  const {
    marketplaceId,
    marketplaceInstallDir,
    pluginEntry,
    cacheIndex,
    identities,
    priorInstallationOwners,
  } = args;
  if (
    !pluginEntry ||
    typeof pluginEntry.name !== 'string' ||
    !pluginEntry.name
  ) {
    return null;
  }

  const resolvedRoot = path.resolve(marketplaceInstallDir);
  const sourcePath =
    typeof pluginEntry.source === 'string' ? pluginEntry.source : null;
  const source = pluginEntry.source;
  if (
    source !== undefined &&
    typeof source !== 'string' &&
    (!isRecord(source) ||
      (source.source !== undefined && typeof source.source !== 'string') ||
      (source.url !== undefined && typeof source.url !== 'string'))
  )
    return null;
  const externalSource =
    isRecord(source) &&
    (source.source === undefined || typeof source.source === 'string') &&
    (source.url === undefined || typeof source.url === 'string')
      ? {
          ...source,
          source: source.source,
          url: manifestSourceUrl(source),
          sha: manifestText(source.sha),
        }
      : undefined;

  let pluginManifest: PluginManifest | null = null;
  let pluginDir: string | null = null;
  let cachePath: string | undefined;
  let cachedAt: string | undefined;
  let provenance: PluginProviderFacet['provenance'];
  let sourceChanged: boolean | undefined;

  if (sourcePath) {
    pluginDir = path.resolve(marketplaceInstallDir, sourcePath);
    if (!isPathInside(resolvedRoot, pluginDir)) {
      return null;
    }
    pluginManifest = readPluginJson(
      path.join(pluginDir, '.claude-plugin', 'plugin.json'),
    );
  } else if (typeof externalSource?.url === 'string') {
    const binding =
      cacheIndex.entries[cacheKey(marketplaceId, pluginEntry.name)];
    const identity = resolveClaudeEntryIdentity(
      identities,
      marketplaceId,
      { entryName: pluginEntry.name },
      cacheIndex,
    );
    const entryName = identity?.bindingOwned ? identity.entryName : undefined;
    const cached =
      identity?.bindingOwned !== true ||
      (binding?.provenance?.marketplaceEntryName !== undefined &&
        binding.provenance.marketplaceEntryName !== pluginEntry.name)
        ? undefined
        : binding;
    // Only an owned index wins partial publication. A slot a colliding entry
    // holds must not undo a published catalog install.
    const prior = cached
      ? undefined
      : priorInstallationOwners.get(pluginEntry.name);
    if (cached) {
      provenance = {
        ...cached.provenance,
        installedAt: cached.provenance?.installedAt ?? cached.cachedAt,
        ...(entryName === undefined ? {} : { marketplaceEntryName: entryName }),
        sourceUrl: stripPluginSourceCredentials(
          cached.provenance?.sourceUrl ?? cached.sourceUrl,
        ),
      };
    } else if (prior) {
      const recorded = {
        ...prior.provenance,
        ...prior.facets.claude?.provenance,
      };
      if (recorded.sourceUrl !== undefined) {
        provenance = {
          ...recorded,
          sourceUrl: stripPluginSourceCredentials(recorded.sourceUrl),
          installedAt: recorded.installedAt ?? '',
          ...(entryName === undefined
            ? {}
            : { marketplaceEntryName: entryName }),
        };
        const priorCopy = prior.facets.claude?.cachePath ?? prior.cachePath;
        // The loser of a shared slot keeps its copy. It goes metadata-only, with
        // its bytes left on disk, once the winner's marketplace removal unbinds
        // the slot, or at once when its row recorded no source (legacy); only a
        // copy the winner's Update retired is swept. Develop deleted those bytes
        // when the winner took the slot. Accepted: revisit if users hit it.
        if (
          identity?.bindingOwned === false &&
          priorCopy &&
          (await fs.promises.stat(priorCopy).then(
            (stat) => stat.isDirectory(),
            () => false,
          ))
        ) {
          pluginDir = priorCopy;
          cachePath = priorCopy;
          cachedAt = prior.facets.claude?.cachedAt ?? prior.cachedAt;
          pluginManifest = readPluginJson(
            path.join(priorCopy, '.claude-plugin', 'plugin.json'),
          );
        }
      }
    }
    if (provenance)
      sourceChanged =
        matchPluginSources(
          provenance.sourceUrl,
          externalSource.url,
          provenance.sourceIdentityComplete === true,
        ) === 'different';
    // Resolution alone verifies kept copies, so a same-source refresh cannot
    // drop the path that later keeps a damaged copy through source drift.
    if (
      cached &&
      (await fs.promises.access(cached.cachePath).then(
        () => true,
        () => false,
      ))
    ) {
      pluginDir = cached.cachePath;
      cachePath = cached.cachePath;
      cachedAt = cached.cachedAt;
      pluginManifest = readPluginJson(
        path.join(pluginDir, '.claude-plugin', 'plugin.json'),
      );
    }
  }

  // CAN-10002: a listing that pins a sha shows that sha, which Install and
  // Update fetch. One that pins only a ref shows the commit its copy here
  // resolved it to, when that copy came from this address.
  const shownSource =
    externalSource &&
    externalSource.sha === undefined &&
    cachePath !== undefined &&
    sourceChanged !== true &&
    provenance?.commit &&
    isRecord(source) &&
    'ref' in source &&
    source.ref != null
      ? { ...externalSource, sha: provenance.commit }
      : externalSource;
  const details = pluginDir
    ? scanPluginDetails(pluginDir, pluginManifest)
    : undefined;
  return {
    provider: 'claude',
    mode: 'native',
    // A row without bytes keeps its entry name: an installed alias could name
    // another entry and merge both rows.
    name: manifestText(pluginManifest?.name) || pluginEntry.name,
    displayName:
      typeof pluginEntry.displayName === 'string'
        ? pluginEntry.displayName.trim() || undefined
        : undefined,
    description:
      manifestText(pluginManifest?.description) ||
      manifestText(pluginEntry.description) ||
      '',
    version:
      manifestText(pluginManifest?.version) ||
      manifestText(pluginEntry.version) ||
      '',
    author:
      manifestAuthor(pluginManifest?.author) ||
      manifestAuthor(pluginEntry.author) ||
      '',
    category: manifestText(pluginEntry.category) || '',
    homepage:
      manifestText(pluginManifest?.homepage) ||
      manifestText(pluginEntry.homepage) ||
      '',
    installLocation: pluginDir ?? '',
    sourcePath: sourcePath || cachePath || '',
    marketplacePath: path.join(
      marketplaceInstallDir,
      '.claude-plugin',
      'marketplace.json',
    ),
    externalSource: shownSource,
    cachePath,
    cachedAt,
    provenance,
    sourceChanged,
    details,
  };
}

export function mergeProviderPluginFacets(input: {
  marketplaceId: string;
  claudePlugins: PluginProviderFacet[];
  codexPlugins: PluginProviderFacet[];
}): PluginInfo[] {
  const byName = new Map<
    string,
    { claude?: PluginProviderFacet; codex?: PluginProviderFacet }
  >();
  for (const facet of input.claudePlugins) {
    const key = facet.name.toLowerCase();
    byName.set(key, { ...byName.get(key), claude: facet });
  }
  for (const facet of input.codexPlugins) {
    const key = facet.name.toLowerCase();
    byName.set(key, { ...byName.get(key), codex: facet });
  }

  return Array.from(byName.values())
    .map((facets) => {
      const canonical = facets.claude ?? facets.codex;
      const codexSupport = facets.codex
        ? 'native'
        : facets.claude
          ? 'compat'
          : 'none';
      const plugin: PluginInfo = {
        name: canonical?.name ?? '',
        displayName:
          facets.codex?.displayName ?? facets.claude?.displayName ?? undefined,
        description:
          facets.claude?.description ?? facets.codex?.description ?? '',
        version: facets.claude?.version ?? facets.codex?.version ?? '',
        author: facets.claude?.author ?? facets.codex?.author ?? '',
        category: facets.claude?.category ?? facets.codex?.category ?? '',
        homepage: facets.claude?.homepage ?? facets.codex?.homepage ?? '',
        logoUrl: facets.codex?.logoUrl ?? facets.claude?.logoUrl,
        sourcePath: canonical?.sourcePath ?? '',
        marketplaceId: input.marketplaceId,
        details: facets.claude?.details ?? facets.codex?.details,
        externalSource:
          facets.claude?.externalSource ?? facets.codex?.externalSource,
        cachePath: facets.claude?.cachePath ?? facets.codex?.cachePath,
        cachedAt: facets.claude?.cachedAt ?? facets.codex?.cachedAt,
        provenance: facets.claude?.provenance ?? facets.codex?.provenance,
        sourceChanged:
          facets.claude?.sourceChanged ?? facets.codex?.sourceChanged,
        providerSupport: {
          claude: facets.claude ? 'native' : 'none',
          codex: codexSupport,
        },
        facets: {
          claude: facets.claude,
          codex: facets.codex,
        },
      };
      return plugin;
    })
    .filter((plugin) => plugin.name)
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function refillCacheIndex(
  index: PluginCacheIndex,
  identities: ClaudeEntryIdentityLookup,
  cache: AnyPluginsCache | null,
): PluginCacheIndex {
  const entries = { ...index.entries };
  for (const marketplace of cache?.version === 2 ? cache.marketplaces : []) {
    for (const plugin of marketplace.plugins) {
      const facet = plugin.facets.claude;
      const provenance = { ...plugin.provenance, ...facet?.provenance };
      // Redaction leaves '' for a URL it cannot parse.
      const sourceUrl = provenance.sourceUrl || facet?.externalSource?.url;
      const identity = resolveSourceClaudeEntryIdentity(
        identities,
        { ...index, entries },
        marketplace.id,
        plugin,
      );
      if (facet?.cachePath && sourceUrl && identity?.bindingOwned) {
        const entryName = identity.entryName;
        entries[cacheKey(marketplace.id, entryName)] ??= {
          cachePath: facet.cachePath,
          sourceUrl,
          cachedAt: facet.cachedAt ?? '',
          provenance: {
            ...provenance,
            sourceUrl: stripPluginSourceCredentials(sourceUrl),
            installedAt: provenance.installedAt ?? facet.cachedAt ?? '',
            installedName: provenance.installedName ?? facet.name,
            marketplaceEntryName: entryName,
            remoteSourceRestricted:
              facet.provenance?.remoteSourceRestricted ??
              plugin.provenance?.remoteSourceRestricted,
          },
        };
      }
    }
  }
  return { ...index, version: 1, entries };
}
