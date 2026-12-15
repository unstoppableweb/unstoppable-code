import { filterStoredSkillContexts } from '../skills/skill-install-context';
import * as fs from 'node:fs';
import { normalizeShareablePluginRef } from '@canopy/protocol';
import { codexRefMarketplaces } from '@canopy/protocol/plugins';
import {
  buildShareablePluginDisplay,
  computePluginShareableRef,
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  normalizeGitHubRepoRef,
  normalizeShareableSource,
  type ShareablePluginRef,
  type ShareablePluginSource,
} from '@canopy/execution-engine/plugin-refs';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  type MarketplaceInfo,
  type PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import { loadSkills } from '../skills/skill-service';
import {
  loadMarketplaces,
  readRefusedSharedPlugins,
  recordSharedPluginRefs,
} from './plugin-service';
import {
  hasPluginCopy,
  hostedPluginFilesMissing,
  marketplacePluginKeys,
  storedPluginSourceUrl,
} from './remote-install-source-gate';
import {
  listedPluginName,
  samePluginName,
  selectedPluginRefs,
  sharedPluginNames,
  sharedPluginRow,
} from './shared-plugin-identity';
import { parseGitHubSource } from '../skills/source-parser';
import { CUSTOM_SOURCE_ID } from '../skills/paths';

export interface ShareablePluginCatalog {
  skills: InstalledSkillInfo[];
  marketplaces: MarketplaceInfo[];
  /**
   * Set for someone else's refs: whether an import may select the row a ref's
   * name means. Asked once the row is picked, so another row of that name
   * never takes the place of one it refuses (CAN-9966).
   */
  mayImport?: (
    marketplace: MarketplaceInfo,
    plugin: PluginInfo,
    name: string,
  ) => boolean;
}

export type ShareablePluginMatch =
  | {
      matchState: 'matched';
      ref: ShareablePluginRef;
      catalogKey: string;
      selection:
        | { kind: 'skill'; sourceId: string; skillName: string }
        | { kind: 'plugin'; marketplaceId: string; pluginName: string };
    }
  | {
      matchState: 'unmatched';
      ref: ShareablePluginRef;
      displayName: string;
      displaySource: string;
    };

export interface ShareablePluginResolutionOptions {
  providerType?: AgentProviderType;
}

export async function loadShareablePluginCatalog(): Promise<ShareablePluginCatalog> {
  const skillsResult = loadSkills();
  if (skillsResult.success && skillsResult.data)
    skillsResult.data = await filterStoredSkillContexts(skillsResult.data);
  return loadMarketplaces().then((marketplacesResult) => ({
    skills: skillsResult.success && skillsResult.data ? skillsResult.data : [],
    marketplaces:
      marketplacesResult.success && marketplacesResult.data
        ? marketplacesResult.data.marketplaces
        : [],
  }));
}

/**
 * CAN-9968: the catalog an import of `refs` may select from. It withholds a
 * plugin the strict check `refused` that has no copy here (its Codex half
 * would still match, and a chat would then download it), and a hosted one
 * whose folder is missing. A row listed under another name isn't selected by
 * its own when the plugin listed under that name was refused. The person's own
 * selections read the whole catalog. CAN-10044 rule P1: a row a pinned ref
 * (its key in `pinnedKeys`) names is withheld while it has no copy here, so
 * no later default-branch download stands in for the pin.
 */
export async function importablePluginCatalog(
  refs: readonly ShareablePluginRef[],
  catalog: ShareablePluginCatalog,
  refused: ReadonlySet<string>,
  pinnedKeys: ReadonlySet<string> = new Set(),
): Promise<ShareablePluginCatalog> {
  const names = refs.flatMap((ref) =>
    ref.type === 'skill' ? [] : [ref.plugin_name],
  );
  const pinned = refs.flatMap((ref) =>
    ref.type !== 'skill' &&
    ref.type !== 'codex_plugin' &&
    ref.marketplace.type === 'github' &&
    pinnedKeys.has(getShareablePluginRefKey(ref))
      ? [{ repo: normalizedRefRepo(ref.marketplace.repo), ref }]
      : [],
  );
  const namesPin = (
    marketplace: MarketplaceInfo,
    own: readonly string[],
  ): boolean =>
    pinned.some(
      ({ repo, ref }) =>
        repo !== undefined &&
        repo === normalizeGitHubRepoFromUrl(marketplace.sourceUrl) &&
        own.some((one) => samePluginName(one, ref.plugin_name)),
    );
  const anyRefused = (
    marketplace: MarketplaceInfo,
    pluginNames: readonly string[],
  ): boolean =>
    marketplacePluginKeys(marketplace, pluginNames).some((key) =>
      refused.has(key),
    );
  const withheld = new Set<PluginInfo>();
  await Promise.all(
    catalog.marketplaces.flatMap((marketplace) =>
      marketplace.plugins.map(async (plugin) => {
        const own = sharedPluginNames(plugin);
        if (!names.some((name) => own.some((one) => samePluginName(one, name))))
          return;
        if (
          (plugin.externalSource === undefined
            ? await hostedPluginFilesMissing(plugin)
            : anyRefused(marketplace, own) && !(await hasPluginCopy(plugin))) ||
          (namesPin(marketplace, own) && !(await hasPluginCopy(plugin)))
        )
          withheld.add(plugin);
      }),
    ),
  );
  return {
    ...catalog,
    mayImport: (marketplace, plugin, name) => {
      const listed = listedPluginName(plugin);
      return (
        !withheld.has(plugin) &&
        (samePluginName(listed, name) || !anyRefused(marketplace, [name]))
      );
    },
  };
}

/**
 * The keys of those `refs` not on this computer that an import is known not to
 * install, from the cached `catalog` alone (CAN-9966): one that isn't from
 * GitHub, or one its marketplace here lists with no address to fetch, a folder
 * it doesn't have, or an address that was refused. The marketplace can still
 * change the last three, so they are told, not skipped.
 */
export function uninstallablePluginRefs(
  refs: readonly ShareablePluginRef[],
  catalog: ShareablePluginCatalog,
): string[] {
  return refs.flatMap((ref) => {
    const source = ref.type === 'skill' ? ref.source : ref.marketplace;
    const blocked =
      source.type !== 'github' ||
      (ref.type !== 'skill' &&
        catalog.marketplaces.some((marketplace) => {
          if (
            normalizeGitHubRepoFromUrl(marketplace.sourceUrl) !==
            normalizeGitHubRepoRef(source.repo)
          )
            return false;
          const row = sharedPluginRow(marketplace.plugins, ref.plugin_name);
          return (
            row !== undefined &&
            (catalog.mayImport?.(marketplace, row, ref.plugin_name) === false ||
              (row.externalSource !== undefined &&
                storedPluginSourceUrl(row) === undefined))
          );
        }));
    return blocked ? [getShareablePluginRefKey(ref)] : [];
  });
}

/** The row `name` means in `marketplace`, when it may be selected. */
function selectableRow(
  catalog: ShareablePluginCatalog,
  marketplace: MarketplaceInfo,
  name: string,
  plugins: readonly PluginInfo[] = marketplace.plugins,
): PluginInfo | undefined {
  const row = sharedPluginRow(plugins, name);
  return row && catalog.mayImport?.(marketplace, row, name) !== false
    ? row
    : undefined;
}

/**
 * How an import turns someone else's refs into selections (CAN-9968): it
 * records them as shared, matches what may be selected, and records what is
 * under its own name too. `preview` only shows the result, so it records
 * nothing.
 */
export async function matchSharedImportRefs(
  refs: readonly ShareablePluginRef[],
  {
    preview = false,
    pinnedKeys,
    ...options
  }: ShareablePluginResolutionOptions & {
    readonly preview?: boolean;
    /** Keys of the refs the caller's checked source pins (rule P1). */
    readonly pinnedKeys?: ReadonlySet<string>;
  } = {},
): Promise<ShareablePluginMatch[]> {
  // Some imports pass refs they only checked loosely.
  const valid = refs.flatMap((ref) => {
    try {
      return [normalizeShareablePluginRef(ref)];
    } catch {
      return [];
    }
  });
  const catalog = await loadShareablePluginCatalog();
  if (!preview) await recordSharedPluginRefs(valid);
  const matches = resolveShareablePluginRefs(
    valid,
    await importablePluginCatalog(
      valid,
      catalog,
      await readRefusedSharedPlugins(),
      pinnedKeys,
    ),
    options,
  );
  if (!preview)
    await recordSharedPluginRefs(
      selectedPluginRefs(
        matches.filter((match) => match.matchState === 'matched'),
      ),
    );
  return matches;
}

/**
 * CAN-10044 rule B4a: of a workflow's required GitHub plugin defaults, the
 * ones an install may download at their pinned commit: the marketplace is
 * already added here and lists the plugin from an outside source with no
 * copy here. A plugin whose marketplace isn't added or doesn't list it, a
 * hosted row, and a copy already here (kept as it is) are left as today.
 */
export async function refsNeedingPinnedInstall(
  refs: readonly ShareablePluginRef[],
  catalog: ShareablePluginCatalog,
): Promise<ShareablePluginRef[]> {
  const needed: ShareablePluginRef[] = [];
  for (const ref of refs) {
    if (
      (ref.type !== 'plugin' && ref.type !== 'claude_plugin') ||
      ref.marketplace.type !== 'github'
    )
      continue;
    const repo = normalizedRefRepo(ref.marketplace.repo);
    if (repo === undefined) continue;
    const marketplace = catalog.marketplaces.find(
      (candidate) => normalizeGitHubRepoFromUrl(candidate.sourceUrl) === repo,
    );
    if (marketplace === undefined) continue;
    const row = sharedPluginRow(marketplace.plugins, ref.plugin_name);
    if (
      row === undefined ||
      row.externalSource === undefined ||
      (await hasPluginCopy(row))
    )
      continue;
    needed.push(ref);
  }
  return needed;
}

/** CAN-10131: one required workflow plugin this computer doesn't have. */
export interface RequiredPluginMissingHere {
  readonly pluginName: string;
  /** The normalized `owner/repo`, or undefined when it isn't one. */
  readonly marketplace: string | undefined;
  readonly marketplaceAdded: boolean;
}

/**
 * CAN-10131 rule R2: of a workflow's required GitHub plugin defaults, the
 * ones the enable check's matcher finds no copy of here, once each, and
 * whether their marketplace is added. A plugin listed twice (as `plugin` and
 * `claude_plugin`, or in two collections) counts once.
 */
export function requiredPluginsMissingHere(
  refs: readonly ShareablePluginRef[],
  catalog: ShareablePluginCatalog,
): RequiredPluginMissingHere[] {
  const seen = new Set<string>();
  const missing: RequiredPluginMissingHere[] = [];
  for (const ref of refs) {
    if (
      (ref.type !== 'plugin' && ref.type !== 'claude_plugin') ||
      ref.marketplace.type !== 'github'
    )
      continue;
    const keys = equivalentShareablePluginRefKeys(ref);
    if (keys.some((key) => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    if (matchShareablePluginRef(ref, catalog).matchState === 'matched')
      continue;
    const repo = normalizedRefRepo(ref.marketplace.repo);
    missing.push({
      pluginName: ref.plugin_name,
      marketplace: repo,
      marketplaceAdded:
        repo !== undefined &&
        catalog.marketplaces.some(
          (candidate) =>
            normalizeGitHubRepoFromUrl(candidate.sourceUrl) === repo,
        ),
    });
  }
  return missing;
}

/**
 * CAN-10131: the plugin catalog R2 reads, strictly. A marketplace read that
 * fails throws, as the enable check's own catalog does, so a failed read is
 * never taken for "nothing is installed".
 */
export async function loadStrictPluginCatalog(): Promise<ShareablePluginCatalog> {
  const result = await loadMarketplaces();
  if (!result.success || !result.data)
    throw new Error('The plugin catalog could not be read.');
  return { skills: [], marketplaces: result.data.marketplaces };
}

function normalizedRefRepo(repo: string): string | undefined {
  try {
    return normalizeGitHubRepoRef(repo);
  } catch {
    return undefined;
  }
}

function normalizeGitHubRepoFromUrl(sourceUrl: string): string | undefined {
  const parsed = parseGitHubSource(sourceUrl);
  if (!parsed) {
    return undefined;
  }

  try {
    return normalizeGitHubRepoRef(`${parsed.owner}/${parsed.repo}`);
  } catch {
    return undefined;
  }
}

function sourceKeysEqual(
  left: ShareablePluginSource | undefined,
  right: ShareablePluginSource,
): boolean {
  if (!left) {
    return false;
  }

  try {
    return (
      JSON.stringify(normalizeShareableSource(left)) ===
      JSON.stringify(normalizeShareableSource(right))
    );
  } catch {
    return false;
  }
}

function matchSkillRef(
  ref: Extract<ShareablePluginRef, { type: 'skill' }>,
  catalog: ShareablePluginCatalog,
): ShareablePluginMatch {
  const normalizedName = ref.skill_name.trim().toLowerCase();
  for (const skill of catalog.skills) {
    if (skill.name.trim().toLowerCase() !== normalizedName) {
      continue;
    }
    if (!sourceKeysEqual(skill.shareableSource, ref.source)) {
      continue;
    }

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

  const display = buildShareablePluginDisplay(ref);
  return {
    matchState: 'unmatched',
    ref,
    displayName: display.title,
    displaySource: display.subtitle,
  };
}

function hasNativeCodexFacet(plugin: {
  facets?: MarketplaceInfo['plugins'][number]['facets'];
}): boolean {
  return (
    plugin.facets?.codex?.provider === 'codex' &&
    plugin.facets.codex.mode === 'native'
  );
}

function matchClaudePluginRef(
  ref: Extract<ShareablePluginRef, { type: 'claude_plugin' }>,
  catalog: ShareablePluginCatalog,
): ShareablePluginMatch {
  if (ref.marketplace.type === 'builtin') {
    for (const marketplace of catalog.marketplaces) {
      if (
        marketplace.id !== BUILTIN_PLUGIN_MARKETPLACE_ID &&
        marketplace.builtIn !== true
      ) {
        continue;
      }
      const plugin = selectableRow(catalog, marketplace, ref.plugin_name);
      if (!plugin) {
        continue;
      }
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
    const display = buildShareablePluginDisplay(ref);
    return {
      matchState: 'unmatched',
      ref,
      displayName: display.title,
      displaySource: display.subtitle,
    };
  }

  let repo: string;
  try {
    repo = normalizeGitHubRepoRef(ref.marketplace.repo);
  } catch {
    const display = buildShareablePluginDisplay(ref);
    return {
      matchState: 'unmatched',
      ref,
      displayName: display.title,
      displaySource: display.subtitle,
    };
  }

  for (const marketplace of catalog.marketplaces) {
    const marketplaceRepo = normalizeGitHubRepoFromUrl(marketplace.sourceUrl);
    if (marketplaceRepo !== repo) {
      continue;
    }
    const plugin = selectableRow(catalog, marketplace, ref.plugin_name);
    if (!plugin) {
      continue;
    }
    if (
      plugin.externalSource &&
      (!plugin.cachePath || !fs.existsSync(plugin.cachePath)) &&
      !hasNativeCodexFacet(plugin)
    ) {
      continue;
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

  const display = buildShareablePluginDisplay(ref);
  return {
    matchState: 'unmatched',
    ref,
    displayName: display.title,
    displaySource: display.subtitle,
  };
}

function matchCodexPluginRef(
  ref: Extract<ShareablePluginRef, { type: 'codex_plugin' }>,
  catalog: ShareablePluginCatalog,
): ShareablePluginMatch {
  for (const marketplace of codexRefMarketplaces(
    ref.marketplace.id,
    catalog.marketplaces,
  )) {
    const plugin = selectableRow(catalog, marketplace, ref.plugin_name);
    if (!plugin) {
      continue;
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

  const display = buildShareablePluginDisplay(ref);
  return {
    matchState: 'unmatched',
    ref,
    displayName: display.title,
    displaySource: display.subtitle,
  };
}

function findMarketplaceForDynamicPluginRef(
  ref: Extract<ShareablePluginRef, { type: 'plugin' }>,
  catalog: ShareablePluginCatalog,
): MarketplaceInfo | undefined {
  if (ref.marketplace.type === 'builtin') {
    return catalog.marketplaces.find(
      (marketplace) =>
        marketplace.id === BUILTIN_PLUGIN_MARKETPLACE_ID ||
        marketplace.builtIn === true,
    );
  }

  let repo: string;
  try {
    repo = normalizeGitHubRepoRef(ref.marketplace.repo);
  } catch {
    return undefined;
  }

  return catalog.marketplaces.find(
    (marketplace) => normalizeGitHubRepoFromUrl(marketplace.sourceUrl) === repo,
  );
}

function matchDynamicPluginRefAsCodex(
  ref: Extract<ShareablePluginRef, { type: 'plugin' }>,
  catalog: ShareablePluginCatalog,
): ShareablePluginMatch {
  const marketplace = findMarketplaceForDynamicPluginRef(ref, catalog);
  const plugin =
    marketplace &&
    selectableRow(
      catalog,
      marketplace,
      ref.plugin_name,
      marketplace.plugins.filter((row) => row.facets.codex),
    );

  if (!marketplace || !plugin) {
    const display = buildShareablePluginDisplay(ref);
    return {
      matchState: 'unmatched',
      ref,
      displayName: display.title,
      displaySource: display.subtitle,
    };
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

function toClaudePluginRef(
  ref: Extract<ShareablePluginRef, { type: 'plugin' }>,
): Extract<ShareablePluginRef, { type: 'claude_plugin' }> {
  return {
    type: 'claude_plugin',
    marketplace: ref.marketplace,
    plugin_name: ref.plugin_name,
  };
}

/** The shareable ref an installed skill travels as, or none for a local one. */
export function portableSkillRef(
  ref: { sourceId: string; skillName: string },
  catalog: ShareablePluginCatalog,
): ShareablePluginRef | undefined {
  if (ref.sourceId === CUSTOM_SOURCE_ID) return undefined;
  const skill = catalog.skills.find(
    (candidate) =>
      candidate.sourceId === ref.sourceId && candidate.name === ref.skillName,
  );
  if (!skill?.shareableSource) return undefined;
  try {
    return normalizeShareablePluginRef({
      type: 'skill',
      source: skill.shareableSource,
      skill_name: skill.name,
    });
  } catch {
    return undefined;
  }
}

/** The shareable ref an installed plugin travels as, or none for a local one. */
export function portablePluginRef(
  ref: { marketplaceId: string; pluginName: string },
  catalog: ShareablePluginCatalog,
): ShareablePluginRef | undefined {
  const marketplace = catalog.marketplaces.find(
    (candidate) => candidate.id === ref.marketplaceId,
  );
  const plugin = marketplace?.plugins.find(
    (candidate) => candidate.name === ref.pluginName,
  );
  return marketplace && plugin
    ? computePluginShareableRef(plugin, marketplace)
    : undefined;
}

export function matchShareablePluginRef(
  ref: ShareablePluginRef,
  catalog: ShareablePluginCatalog,
  options?: ShareablePluginResolutionOptions,
): ShareablePluginMatch {
  if (ref.type === 'skill') {
    return matchSkillRef(ref, catalog);
  }
  if (ref.type === 'plugin') {
    if (options?.providerType === 'codex') {
      const codexMatch = matchDynamicPluginRefAsCodex(ref, catalog);
      if (codexMatch.matchState === 'matched') {
        return codexMatch;
      }
    }
    const claudeMatch = matchClaudePluginRef(toClaudePluginRef(ref), catalog);
    return claudeMatch.matchState === 'matched'
      ? { ...claudeMatch, ref }
      : {
          ...claudeMatch,
          ref,
          displayName: buildShareablePluginDisplay(ref).title,
          displaySource: buildShareablePluginDisplay(ref).subtitle,
        };
  }
  if (ref.type === 'codex_plugin') {
    return matchCodexPluginRef(ref, catalog);
  }
  return matchClaudePluginRef(ref, catalog);
}

export function resolveShareablePluginRefs(
  refs: readonly ShareablePluginRef[],
  catalog: ShareablePluginCatalog,
  options?: ShareablePluginResolutionOptions,
): ShareablePluginMatch[] {
  const seen = new Set<string>();
  const result: ShareablePluginMatch[] = [];
  for (const ref of refs) {
    let key: string;
    try {
      key = getShareablePluginRefKey(ref);
    } catch {
      continue;
    }
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(matchShareablePluginRef(ref, catalog, options));
  }
  return result;
}
