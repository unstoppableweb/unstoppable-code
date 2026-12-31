/**
 * `parseGitHubSource` is adapted from https://github.com/vercel-labs/skills
 * Original source: MIT License
 * https://github.com/vercel-labs/skills/blob/main/src/source-parser.ts
 */

import { parseShareableGitHubSource } from '@canopy/plugin-interop/github-repo';

import { BRAND } from '@canopy/brand/current';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  OFFICIAL_CODEX_MARKETPLACE_IDS,
} from '@canopy/protocol/plugins';
import type { MarketplaceInfo, PluginInfo } from './types/plugins';
import {
  buildShareablePluginRef,
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  isShareablePluginRef,
  listedPluginName,
  recordedClaudeEntryName,
  samePluginName,
  sharedPluginMatches,
  sharedPluginNames,
  sharedPluginRow,
  type PluginShareKeys,
  isValidGitHubRepoRef,
  normalizeGitHubRepoRef,
  normalizeShareablePluginRef,
  normalizeShareableSource,
  serializeCodexPluginSource,
  serializeShareableSource,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';

export {
  buildShareablePluginRef,
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  isShareablePluginRef,
  listedPluginName,
  recordedClaudeEntryName,
  samePluginName,
  sharedPluginMatches,
  sharedPluginNames,
  sharedPluginRow,
  isValidGitHubRepoRef,
  normalizeGitHubRepoRef,
  normalizeShareablePluginRef,
  normalizeShareableSource,
  serializeCodexPluginSource,
  serializeShareableSource,
};

export type {
  PluginShareKeys,
  SharedPluginRow,
  ShareableClaudePluginRef,
  ShareableCodexBuiltinMarketplaceSource,
  ShareableCodexPluginRef,
  ShareableCodexPluginSource,
  ShareableDynamicPluginRef,
  ShareableGitHubSource,
  ShareablePluginRef,
  ShareablePluginSource,
  ShareableSkillRef,
} from '@canopy/protocol/plugins';

export function shareablePluginSourceLabel(ref: ShareablePluginRef): string {
  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  return source.type === 'codex-builtin'
    ? serializeCodexPluginSource(source)
    : serializeShareableSource(source);
}

export function buildShareablePluginDisplay(ref: ShareablePluginRef): {
  title: string;
  subtitle: string;
} {
  if (ref.type === 'skill') {
    const title = (ref.skill_name ?? '').trim();
    const subtitle =
      ref.source.type === 'builtin'
        ? `Built-in (${BRAND.displayName})`
        : normalizeGitHubRepoRef(ref.source.repo);
    return { title, subtitle };
  }

  if (ref.type === 'codex_plugin') {
    const title = (ref.plugin_name ?? '').trim();
    const subtitle = `Codex built-in (${ref.marketplace.id.trim()})`;
    return { title, subtitle };
  }

  const title = (ref.plugin_name ?? '').trim();
  const subtitle =
    ref.marketplace.type === 'builtin'
      ? `Built-in (${BRAND.displayName})`
      : normalizeGitHubRepoRef(ref.marketplace.repo);
  return { title, subtitle };
}

export { parseShareableGitHubSource };

export function pluginShareableRefKeys(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): PluginShareKeys | undefined {
  const ref = computePluginShareableRef(plugin, marketplace);
  if (ref === undefined || ref.type === 'skill') return undefined;
  if (ref.type === 'codex_plugin') {
    const keys = [getShareablePluginRefKey(ref)];
    return { listed: keys, all: keys };
  }
  const all = sharedPluginNames(plugin).flatMap((name) =>
    name.trim().length === 0
      ? []
      : equivalentShareablePluginRefKeys({ ...ref, plugin_name: name.trim() }),
  );
  return {
    listed: equivalentShareablePluginRefKeys({
      ...ref,
      plugin_name: listedPluginName(plugin).trim(),
    }),
    all: [...new Set(all)],
  };
}

export function computePluginShareableRef(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): ShareablePluginRef | undefined {
  return buildShareablePluginRef(plugin, marketplace, (sourceUrl) =>
    parseShareableGitHubSource(sourceUrl),
  );
}

export function ownShareRefKeys(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): readonly string[] {
  const keys = pluginShareableRefKeys(plugin, marketplace);
  if (keys === undefined) return [];
  const othersListed = new Set(
    marketplace.plugins.flatMap((row) =>
      row === plugin || row.name === plugin.name
        ? []
        : (pluginShareableRefKeys(row, marketplace)?.listed ?? []),
    ),
  );
  return [
    ...keys.listed,
    ...keys.all.filter(
      (key) => !keys.listed.includes(key) && !othersListed.has(key),
    ),
  ];
}

export function samePluginRefKeys(
  ref: ShareablePluginRef,
  ownName: string | undefined,
): ReadonlySet<string> {
  const keys = equivalentShareablePluginRefKeys(ref);
  const own = ownName?.trim() ?? '';
  if (ref.type === 'skill' || ref.type === 'codex_plugin' || own.length === 0)
    return new Set(keys);
  return new Set([
    ...keys,
    ...equivalentShareablePluginRefKeys({ ...ref, plugin_name: own }),
  ]);
}

export interface ParsedGitHubSource {
  owner: string;
  repo: string;
  branch?: string;
  subPath?: string;
}

export function parseGitHubSource(input: string): ParsedGitHubSource | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(
    /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+))?)?(?:\/)?$/i,
  );
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      branch: urlMatch[3] || undefined,
      subPath: urlMatch[4] || undefined,
    };
  }

  const noPrefixMatch = trimmed.match(
    /^(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/)?$/i,
  );
  if (noPrefixMatch) {
    return { owner: noPrefixMatch[1], repo: noPrefixMatch[2] };
  }

  const shortMatch = trimmed.match(/^([^/\s]+)\/([^/\s@]+)(?:@[^/\s]+)?$/);
  if (shortMatch) {
    return { owner: shortMatch[1], repo: shortMatch[2] };
  }

  return null;
}

export const pluginKey = (
  kind: 'github' | 'marketplace',
  place: string,
  name: string,
): string =>
  [kind, place, name].map((part) => part.trim().toLowerCase()).join(':');

export function marketplaceRepository(sourceUrl: string): string | undefined {
  const parsed = parseGitHubSource(
    sourceUrl
      .trim()
      .replace(/^(?:ssh:\/\/)?git@github\.com[:/]/i, 'https://github.com/')
      .replace(/^(https?:\/\/)[^/@]*@/i, '$1'),
  );
  if (!parsed) return undefined;
  try {
    return normalizeGitHubRepoRef(`${parsed.owner}/${parsed.repo}`);
  } catch {
    return undefined;
  }
}

export function marketplacePluginKeys(
  marketplace: { readonly id: string; readonly sourceUrl: string },
  pluginNames: readonly string[],
): string[] {
  const repository = marketplaceRepository(marketplace.sourceUrl);
  const ids = OFFICIAL_CODEX_MARKETPLACE_IDS.has(marketplace.id)
    ? [...OFFICIAL_CODEX_MARKETPLACE_IDS]
    : [marketplace.id];
  return pluginNames.flatMap((name) => [
    ...ids.map((id) => pluginKey('marketplace', id, name)),
    ...(repository === undefined
      ? []
      : [pluginKey('github', repository, name)]),
  ]);
}

export function sharedPluginKey(ref: ShareablePluginRef): string | undefined {
  if (ref.type === 'skill') return undefined;
  if (ref.type === 'codex_plugin')
    return pluginKey('marketplace', ref.marketplace.id, ref.plugin_name);
  if (ref.marketplace.type === 'builtin')
    return pluginKey(
      'marketplace',
      BUILTIN_PLUGIN_MARKETPLACE_ID,
      ref.plugin_name,
    );
  try {
    return pluginKey(
      'github',
      normalizeGitHubRepoRef(ref.marketplace.repo),
      ref.plugin_name,
    );
  } catch {
    return undefined;
  }
}

export function sharedKeysNameMarketplace(
  sharedKeys: readonly string[],
  sourceUrl: string,
  listed: ReadonlyArray<{ readonly id: string; readonly sourceUrl: string }>,
): boolean {
  const bare = (repo: string | undefined): string | undefined =>
    repo?.replace(/\.git$/i, '');
  const repository = bare(marketplaceRepository(sourceUrl));
  const sameSource = (other: string): boolean =>
    repository === undefined
      ? other.trim() === sourceUrl.trim()
      : bare(marketplaceRepository(other)) === repository;
  const ids = new Set(
    listed.filter((entry) => sameSource(entry.sourceUrl)).map((m) => m.id),
  );
  if (repository !== undefined) {
    ids.add(repository);
    ids.add(`${repository}.git`);
  }
  if ([...ids].some((id) => OFFICIAL_CODEX_MARKETPLACE_IDS.has(id)))
    for (const id of OFFICIAL_CODEX_MARKETPLACE_IDS) ids.add(id);
  const prefixes = [
    ...(repository === undefined
      ? []
      : [repository, `${repository}.git`].map((repo) =>
          pluginKey('github', repo, ''),
        )),
    ...[...ids].map((id) => pluginKey('marketplace', id, '')),
  ];
  return sharedKeys.some((key) =>
    prefixes.some((prefix) => key.startsWith(prefix)),
  );
}
