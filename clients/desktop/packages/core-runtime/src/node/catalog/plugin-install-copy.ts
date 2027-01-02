import {
  recordedClaudeEntryName,
  type MarketplaceInfo,
  type PluginCopyProvenance,
  type PluginDetails,
  type PluginInfo,
  type PluginProviderFacet,
} from '@canopy/protocol/plugins';
import type { PluginWriteOriginatingCaller } from './plugin-write-host';

import {
  planPluginCopyReplacement,
  resolveClaudeEntryIdentity,
  type ClaudeEntryIdentityLookup,
  type PluginCopyIndex,
} from './plugin-copy-retirement';
import type { Revision } from './plugin-install-source';

export interface CopySnapshot {
  readonly index: PluginCopyIndex;
  readonly identities: ClaudeEntryIdentityLookup;
}

export interface DownloadedPlugin {
  readonly cachePath: string;
  readonly commit?: string;
  readonly manifest?: Pick<
    PluginProviderFacet,
    'name' | 'description' | 'author' | 'homepage' | 'version'
  >;
  readonly details: PluginDetails;
}

export interface PluginPayloadPort {
  readonly platform: NodeJS.Platform;
  isManagedCopy(path: string): boolean;
  materialize(input: {
    directoryName: string;
    sourceUrl: string;
    revision?: Revision;
    followRedirects: boolean;
    origin: PluginWriteOriginatingCaller | 'catalog';
  }): Promise<DownloadedPlugin>;
  matchPluginSources(
    recorded: string,
    advertised: string,
    complete: boolean,
  ): 'exact' | 'alias' | 'different';
  stripPluginSourceCredentials(source: string): string;
}

export function hasPluginSkills(row: PluginInfo): boolean {
  return [row, ...Object.values(row.facets)].some(
    (item) => (item?.details?.skills.length ?? 0) > 0,
  );
}

export class PluginListingChanged extends Error {
  constructor() {
    super(
      "This plugin's listing changed. Refresh the marketplace and try again.",
    );
  }
}

interface Selection {
  readonly row?: PluginInfo;
  readonly entryName: string;
  readonly previous?: PluginCopyIndex['entries'][string];
  readonly name: string;
  readonly revision?: Revision;
  readonly subdir: boolean;
}

function sourceOf(row: PluginInfo | undefined): string | undefined {
  return row?.facets.claude?.externalSource?.url ?? row?.externalSource?.url;
}

export function selectPluginCopy(
  snapshot: CopySnapshot,
  marketplace: MarketplaceInfo,
  requestedName: string,
  sourceUrl: string,
  payload: PluginPayloadPort,
): Selection {
  const { identities, index } = snapshot;
  const listed = identities.entries.filter(
    (entry) =>
      entry.marketplaceId === marketplace.id && entry.sourceUrl !== undefined,
  );
  const byEntry = (name: string): (typeof listed)[number] | undefined =>
    listed.find((entry) => entry.entryName === name);
  const findRow = (name: string): PluginInfo | undefined => {
    const named = marketplace.plugins.filter(
      (row) => row.name.toLowerCase() === name.toLowerCase(),
    );
    const sourced = named.filter((row) => sourceOf(row) === sourceUrl);
    const row = sourced.length === 1 ? sourced[0] : named[0];
    const recorded = recordedClaudeEntryName(row);
    if (
      !row ||
      (recorded !== undefined &&
        recorded !== name &&
        byEntry(name)?.sourceUrl === sourceUrl &&
        sourceOf(row) !== sourceUrl)
    )
      return marketplace.plugins.find(
        (plugin) => recordedClaudeEntryName(plugin) === name,
      );
    return row;
  };
  let name = requestedName;
  let row = findRow(name);
  const matches = (url?: string): boolean =>
    url !== undefined &&
    payload.matchPluginSources(sourceUrl, url, true) !== 'different';
  if (
    listed.length &&
    !matches(sourceOf(row)) &&
    !matches(byEntry(name)?.sourceUrl)
  ) {
    const candidates = listed.filter((entry) => matches(entry.sourceUrl));
    if (
      byEntry(name) ||
      candidates.length !== 1 ||
      candidates[0].gitSubdir !== undefined
    )
      throw new PluginListingChanged();
    name = candidates[0].entryName;
    row = findRow(name);
  }
  const identity = resolveClaudeEntryIdentity(
    identities,
    marketplace.id,
    {
      entryName: row?.facets.claude ? recordedClaudeEntryName(row) : undefined,
      requestedName: row?.facets.claude?.name ?? name,
    },
    index,
  );
  if (!identity) throw new PluginListingChanged();
  const entry = byEntry(identity.entryName);
  const revision = entry?.pinned ?? entry?.gitSubdir;
  const shown = row?.facets.claude?.externalSource ?? row?.externalSource;
  if (
    revision === 'invalid' ||
    (revision && revision.url !== sourceUrl) ||
    (!entry &&
      (shown?.source === 'git-subdir' ||
        shown?.sha !== undefined ||
        (shown && 'ref' in shown && shown.ref != null)))
  )
    throw new PluginListingChanged();
  return {
    row,
    name,
    entryName: identity.entryName,
    previous: identity.bindingOwned
      ? index.entries[`${marketplace.id}/${identity.entryName}`]
      : undefined,
    revision,
    subdir: entry?.gitSubdir !== undefined,
  };
}

function bindsSource(
  binding: PluginCopyIndex['entries'][string],
  sourceUrl: string,
  payload: PluginPayloadPort,
): boolean {
  const { provenance } = binding;
  return (
    binding.sourceUrl === sourceUrl ||
    (provenance !== undefined &&
      payload.matchPluginSources(
        provenance.sourceUrl,
        sourceUrl,
        provenance.sourceIdentityComplete === true,
      ) !== 'different')
  );
}

export function automaticInstallRestricted(input: {
  readonly index: PluginCopyIndex;
  readonly marketplace: MarketplaceInfo;
  readonly requestedName: string;
  readonly selection: Selection;
  readonly sourceUrl: string;
  readonly payload: PluginPayloadPort;
  readonly sharedKeys: readonly string[] | undefined;
}): boolean {
  const { index, marketplace, selection, sourceUrl, payload } = input;
  const own = `${marketplace.id}/`;
  const bindings = Object.entries(index.entries);
  const shared = index.shared ?? {};
  const isShared =
    index.sharedUnknown === true ||
    (input.sharedKeys
      ? input.sharedKeys.some((key) => shared[key] !== undefined)
      : Object.keys(shared).length > 0);
  if (
    isShared &&
    !bindings.some(
      ([key, binding]) =>
        key.startsWith(own) &&
        binding.sourceUrl === sourceUrl &&
        binding.provenance?.remoteSourceRestricted !== true,
    )
  )
    return true;
  const requested = input.requestedName.toLowerCase();
  const rows = [
    selection.row,
    marketplace.plugins.find((row) => row.name.toLowerCase() === requested),
  ].filter((row): row is PluginInfo => row !== undefined);
  if (
    rows.some(
      (row) =>
        (row.facets.claude?.provenance ?? row.provenance)
          ?.remoteSourceRestricted === true,
    )
  )
    return true;
  const keys = new Set([`${own}${selection.entryName}`]);
  const copies = new Set([selection.previous?.cachePath]);
  for (const row of rows) {
    const entryName = recordedClaudeEntryName(row);
    if (entryName !== undefined) keys.add(`${own}${entryName}`);
    copies.add(row.facets.claude?.cachePath);
    copies.add(row.cachePath);
  }
  return bindings.some(
    ([key, binding]) =>
      binding.provenance?.remoteSourceRestricted === true &&
      (keys.has(key) ||
        copies.has(binding.cachePath) ||
        (key.startsWith(own) && bindsSource(binding, sourceUrl, payload))),
  );
}

export function sameCheckout(before: Selection, after: Selection): boolean {
  return (
    before.entryName === after.entryName &&
    before.name === after.name &&
    before.row?.facets.claude?.cachePath ===
      after.row?.facets.claude?.cachePath &&
    before.previous?.cachePath === after.previous?.cachePath &&
    before.row?.cachePath === after.row?.cachePath &&
    sourceOf(before.row) === sourceOf(after.row) &&
    before.subdir === after.subdir &&
    before.revision?.sha === after.revision?.sha &&
    before.revision?.ref === after.revision?.ref &&
    before.revision?.path === after.revision?.path
  );
}

function mergeRows(
  marketplace: MarketplaceInfo,
  current: PluginInfo | undefined,
  facet: PluginProviderFacet,
): MarketplaceInfo {
  const replaced = new Set(
    marketplace.plugins.filter(
      (row) =>
        row === current || row.name.toLowerCase() === facet.name.toLowerCase(),
    ),
  );
  const pairs = new Map<string, PluginInfo['facets']>([
    [facet.name.toLowerCase(), { claude: facet }],
  ]);
  for (const row of replaced) {
    const codex = row.facets.codex;
    if (!codex) continue;
    const name = codex.name.toLowerCase();
    pairs.set(name, { ...pairs.get(name), codex });
  }
  const merged = Array.from(pairs.values(), (facets): PluginInfo => {
    const primary = facets.claude ?? facets.codex;
    if (!primary) throw new PluginListingChanged();
    return {
      marketplaceId: marketplace.id,
      name: primary.name,
      sourcePath: primary.sourcePath,
      displayName: facets.codex?.displayName ?? primary.displayName,
      logoUrl: facets.codex?.logoUrl ?? primary.logoUrl,
      description: primary.description ?? '',
      author: primary.author ?? '',
      version: primary.version ?? '',
      category: primary.category ?? '',
      homepage: primary.homepage ?? '',
      details: primary.details,
      externalSource: primary.externalSource,
      cachePath: primary.cachePath,
      cachedAt: primary.cachedAt,
      provenance: primary.provenance,
      sourceChanged: primary.sourceChanged,
      providerSupport: {
        claude: facets.claude ? 'native' : 'none',
        codex: facets.codex ? 'native' : 'compat',
      },
      facets,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const plugins: PluginInfo[] = [];
  let placed = false;
  for (const row of marketplace.plugins) {
    if (!replaced.has(row)) plugins.push(row);
    else if (!placed) {
      plugins.push(...merged);
      placed = true;
    }
  }
  if (!placed) plugins.push(...merged);
  return { ...marketplace, plugins, pluginCount: plugins.length };
}

export function planInstalledCopy(input: {
  snapshot: CopySnapshot;
  selection: Selection;
  marketplace: MarketplaceInfo;
  copy: DownloadedPlugin;
  payload: PluginPayloadPort;
  sourceUrl: string;
  restricted: boolean;
  cachedAt: string;
}): { index: PluginCopyIndex; marketplace: MarketplaceInfo } {
  const {
    snapshot,
    selection,
    marketplace,
    copy,
    payload,
    sourceUrl,
    cachedAt,
  } = input;
  const { cachePath, commit, manifest, details } = copy;
  if (
    !payload.isManagedCopy(cachePath) ||
    selection.previous?.cachePath === cachePath ||
    selection.row?.cachePath === cachePath ||
    (selection.revision && !commit) ||
    (selection.revision?.sha &&
      selection.revision.sha.toLowerCase() !== commit?.toLowerCase())
  )
    throw new PluginListingChanged();
  const name = manifest?.name || selection.name;
  const stripped = payload.stripPluginSourceCredentials(sourceUrl);
  const provenance: PluginCopyProvenance = {
    sourceUrl: stripped,
    sourceIdentityComplete: stripped === sourceUrl,
    commit,
    manifestRequired: manifest !== undefined,
    installedAt: cachedAt,
    marketplaceEntryName: selection.entryName,
    installedName: name,
    reinstalled: selection.previous !== undefined,
    remoteSourceRestricted: input.restricted || undefined,
  };
  const { index } = planPluginCopyReplacement({
    ...snapshot,
    marketplaceId: marketplace.id,
    entryName: selection.entryName,
    replacement: { cachePath, sourceUrl, cachedAt, provenance },
    currentPlugin: selection.row,
    isManagedCopy: (path) => payload.isManagedCopy(path),
    platform: payload.platform,
  });
  const facet: PluginProviderFacet = {
    provider: 'claude',
    mode: 'native',
    name,
    description: manifest?.description ?? '',
    author: manifest?.author ?? '',
    homepage: manifest?.homepage ?? '',
    version: manifest?.version ?? '',
    category: '',
    installLocation: cachePath,
    sourcePath: cachePath,
    cachePath,
    cachedAt,
    provenance,
    details,
    externalSource: {
      source: selection.subdir ? 'git-subdir' : 'github',
      url: sourceUrl,
      sha:
        selection.revision &&
        (!selection.subdir ||
          selection.revision.sha ||
          selection.revision.ref !== undefined)
          ? commit
          : undefined,
    },
  };
  return { index, marketplace: mergeRows(marketplace, selection.row, facet) };
}
