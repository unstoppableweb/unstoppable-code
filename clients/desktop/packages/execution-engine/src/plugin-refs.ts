import { parseShareableGitHubSource } from '@canopy/plugin-interop/github-repo';
// ---------------------------------------------------------------------------
// Shared portable plugin-ref helpers.
//
// This module re-exports the portable ref contracts from `@canopy/protocol`
// (the single source of truth for wire shapes) and adds desktop/web-friendly
// display helpers used by:
//   - pipeline `plugin_collections` defaults (shareable YAML)
//   - `canopy.json` chat hook action `plugins` arrays
//   - top-level `canopy.json.plugins` source-controlled plugin recommendations
//
// Collection refs themselves are intentionally NOT represented here. Any
// local override UI that needs Collections uses `ChatTabPluginSelections`
// separately, and shared Collections use their own document contract. The
// top-level `canopy.json.plugins` surface still accepts only
// `ShareablePluginRef` shapes — Collections, MCP servers, local-only skills,
// and local-only plugin marketplaces must be filtered out before write.
// ---------------------------------------------------------------------------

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
  normalizePluginName,
  normalizeShareablePluginRef,
  normalizeShareableSource,
  normalizeSkillName,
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
  normalizePluginName,
  normalizeShareablePluginRef,
  normalizeShareableSource,
  normalizeSkillName,
  serializeCodexPluginSource,
  serializeShareableSource,
};

export type {
  PluginShareKeys,
  SharedPluginRow,
  ShareableBuiltinSource,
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

// ---------------------------------------------------------------------------
// Display helpers (desktop/web specific UI labels).
// ---------------------------------------------------------------------------

/**
 * Return user-facing display strings for a `ShareablePluginRef`.
 *
 * - `title` is the primary label (skill or plugin name), case preserved.
 * - `subtitle` is a short source description (built-in label or owner/repo).
 *
 * These strings are used by both the pipeline preview rows and the hook
 * selector pills so users see a consistent label no matter which surface
 * renders the ref.
 */
/**
 * The public source a share dialog names for a reference: the serialized
 * marketplace/skill source (e.g. `github:owner/repo`, the built-in id), which
 * is exactly what the published reference pins.
 */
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

/**
 * Which public source a marketplace plugin can be shared under, or `undefined`
 * when it cannot be shared. Shared by the desktop renderer (the Marketplace's
 * share affordances) and the desktop main process (the portal's
 * `portal.plugins.share_plugin` command and the per-row `shareable` flag), so
 * the web portal shows exactly the Share buttons the desktop shows.
 */
export { parseShareableGitHubSource };

/**
 * Every key a share may have named this row by (CAN-10001): its ref under each
 * of {@link sharedPluginNames}, and their twins. An older share named an
 * installed plugin by its own name.
 */
export function pluginShareableRefKeys(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): PluginShareKeys | undefined {
  const ref = computePluginShareableRef(plugin, marketplace);
  if (ref === undefined || ref.type === 'skill') return undefined;
  // A Codex plugin goes by its own name only.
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

/**
 * The reference a plugin row is shared by: named as its marketplace lists it,
 * a Codex plugin by its own name (CAN-10032, `buildShareablePluginRef`).
 */
export function computePluginShareableRef(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): ShareablePluginRef | undefined {
  return buildShareablePluginRef(plugin, marketplace, (sourceUrl) =>
    parseShareableGitHubSource(sourceUrl),
  );
}

/**
 * The keys this account's own earlier share of `plugin` may carry
 * (CAN-10032): its listed keys, then its other names', leaving out any that
 * another row of the marketplace is listed under, which names that row.
 */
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

/**
 * The keys of `ref`, and of the ref an older share gave the same plugin by
 * its own name, `ownName` (CAN-10032): a list that already holds either
 * names this plugin.
 */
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

// ---------------------------------------------------------------------------
// Which marketplaces a share named (CAN-9985, CAN-10040), shared by desktop
// main's install gate and the Codex app-server's shared-marketplace guard in
// `node/plugins/catalog-read-health.ts`. Kept in modules Electron main
// already bundles, so its backend graph does not grow (CAN-9913).
//
// `parseGitHubSource` is adapted from https://github.com/vercel-labs/skills
// (MIT License), src/source-parser.ts.
// ---------------------------------------------------------------------------

export interface ParsedGitHubSource {
  owner: string;
  repo: string;
  branch?: string;
  subPath?: string;
}

/**
 * Parse a GitHub source string into its components.
 * Accepts: `owner/repo`, `github.com/owner/repo`,
 * `https://github.com/owner/repo/tree/branch/path`, with optional `.git` suffix.
 */
export function parseGitHubSource(input: string): ParsedGitHubSource | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Full URL: https://github.com/owner/repo/tree/branch/path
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

  // github.com/owner/repo (no protocol)
  const noPrefixMatch = trimmed.match(
    /^(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/)?$/i,
  );
  if (noPrefixMatch) {
    return { owner: noPrefixMatch[1], repo: noPrefixMatch[2] };
  }

  // owner/repo shorthand (strip @skill-name suffix if present)
  const shortMatch = trimmed.match(/^([^/\s]+)\/([^/\s@]+)(?:@[^/\s]+)?$/);
  if (shortMatch) {
    return { owner: shortMatch[1], repo: shortMatch[2] };
  }

  return null;
}

/** Each part trimmed and lowercased alone, as the ref matcher compares it. */
export const pluginKey = (
  kind: 'github' | 'marketplace',
  place: string,
  name: string,
): string =>
  [kind, place, name].map((part) => part.trim().toLowerCase()).join(':');

/** The GitHub repository a marketplace was added from, by https or ssh. */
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

/**
 * Every key a share may have recorded this marketplace's plugin under, by any
 * of its names. Codex's official catalog is one under all its ids (CAN-9966).
 */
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

/**
 * How the plugin index records a plugin a share named (CAN-9968): by where
 * the ref says it is and its name, never its address, which the marketplace
 * can change. None for a skill, or a ref that names no repository.
 */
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

/**
 * CAN-9985: whether the index's `shared` keys name a plugin of the marketplace
 * fetched from `sourceUrl`: by its repository, or by the id of a listed
 * marketplace added from there. Any of its names counts.
 */
export function sharedKeysNameMarketplace(
  sharedKeys: readonly string[],
  sourceUrl: string,
  listed: ReadonlyArray<{ readonly id: string; readonly sourceUrl: string }>,
): boolean {
  // A share's repo may keep a `.git` its marketplace's URL drops.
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
