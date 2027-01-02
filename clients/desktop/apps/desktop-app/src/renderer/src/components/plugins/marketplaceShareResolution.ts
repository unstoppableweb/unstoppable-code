import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  createMarketplaceShareResolver,
  type MarketplaceShareResolver,
} from '@canopy/desktop-shared/lib/marketplace-share-resolution';
import {
  computePluginShareableRef,
  getShareablePluginRefKey,
  ownShareRefKeys,
  pluginShareableRefKeys,
  sharedPluginMatches,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import {
  CURATED_PLUGIN_MARKETPLACE_ID,
  type MarketplaceInfo,
} from '@canopy/execution-engine/types/plugins';
import {
  MARKETPLACE_SHARE_BLOCKED_REASONS,
  type MarketplaceEntryShareResolution,
  type MarketplaceEntryShareState,
} from '@canopy/protocol/sharing';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import type { SharedSkillSummary } from '@canopy/protocol/skills';
import {
  collectionShareBlockedState,
  pluginDisplayName,
} from '@canopy/ui-shared/lib';
import type { UnifiedPluginEntry } from '@/lib/unifiedPluginEntries';
import {
  ownedShareTargetForEntry,
  type OwnedShareSources,
  type OwnedShareTarget,
} from './useMarketplaceOwnedShare';

export interface PluginShareTarget {
  pluginRef: ShareablePluginRef;
  refKeys?: readonly string[];
  name: string;
  description?: string | null;
}

export type MarketplaceShareActivation =
  | { kind: 'plugin'; target: PluginShareTarget }
  | { kind: 'owned'; target: OwnedShareTarget };

export type MarketplaceShareResolution =
  | { status: 'shareable'; activation: MarketplaceShareActivation }
  | { status: 'blocked'; reason: string };

export interface MarketplaceShareSources extends OwnedShareSources {
  marketplaces: readonly MarketplaceInfo[];
  sharedSkills: readonly SharedSkillSummary[];
  sharedPlugins?: readonly SharedPluginSummary[];
}

export type MarketplaceEntryShareResolver = (
  entry: Pick<UnifiedPluginEntry, 'ref' | 'kind' | 'components'>,
) => MarketplaceShareResolution | null;

const REASONS = MARKETPLACE_SHARE_BLOCKED_REASONS;

function blocked(reason: string): MarketplaceShareResolution {
  return { status: 'blocked', reason };
}

function curatedMarketplaceId(
  marketplaces: readonly MarketplaceInfo[],
): string | undefined {
  return marketplaces.find(
    (marketplace) =>
      marketplace.curated === true ||
      marketplace.id === CURATED_PLUGIN_MARKETPLACE_ID,
  )?.id;
}

function pluginActivation(
  sharing: MarketplaceEntryShareResolution,
  marketplaces: MarketplaceShareResolver,
): MarketplaceShareResolution {
  if (sharing.status === 'blocked') return sharing;
  const target = sharing.target;
  if (target.kind !== 'plugin') return blocked(REASONS.unavailable);
  const found = marketplaces.findPlugin(
    target.marketplaceId,
    target.pluginName,
  );
  if (found.status !== 'resolved') return blocked(REASONS.unavailable);
  const pluginRef = computePluginShareableRef(
    found.match.plugin,
    found.match.marketplace,
  );
  if (!pluginRef) return blocked(REASONS.noPublicSource);
  return {
    status: 'shareable',
    activation: {
      kind: 'plugin',
      target: {
        pluginRef,
        refKeys: ownShareRefKeys(found.match.plugin, found.match.marketplace),
        name: target.displayName,
        description: found.match.plugin.description,
      },
    },
  };
}

export function createMarketplaceEntryShareResolver(
  sources: MarketplaceShareSources,
): MarketplaceEntryShareResolver {
  const plugins = createMarketplaceShareResolver(
    sources.marketplaces,
    pluginDisplayName,
  );
  const curatedId = curatedMarketplaceId(sources.marketplaces);

  const owned = (
    entry: Pick<UnifiedPluginEntry, 'ref'>,
  ): MarketplaceShareResolution | null => {
    const target = ownedShareTargetForEntry(entry, sources);
    return target
      ? { status: 'shareable', activation: { kind: 'owned', target } }
      : null;
  };

  const skills = new Map<string, (typeof sources.skills)[number][]>();
  const remoteSkills = new Map<string, (typeof sources.skills)[number][]>();
  for (const skill of sources.skills) {
    const key = JSON.stringify([skill.sourceId, skill.name]);
    skills.set(key, [...(skills.get(key) ?? []), skill]);
    if (skill.remote)
      remoteSkills.set(skill.remote.remoteId, [
        ...(remoteSkills.get(skill.remote.remoteId) ?? []),
        skill,
      ]);
  }
  const sharedSkills = new Map(
    sources.sharedSkills.map((skill) => [skill.id, skill]),
  );
  const sharedPlugins = new Map(
    (sources.sharedPlugins ?? []).map((plugin) => [plugin.externalId, plugin]),
  );
  const pluginRows = sources.marketplaces.flatMap((marketplace) =>
    marketplace.plugins.flatMap((plugin) => {
      const keys = pluginShareableRefKeys(plugin, marketplace);
      return keys === undefined
        ? []
        : [{ keys, resolution: plugins.plugin(marketplace.id, plugin.name) }];
    }),
  );
  const pluginsSharedAs = (refKey: string): MarketplaceEntryShareResolution[] =>
    sharedPluginMatches([refKey], pluginRows, ({ keys }) => keys).map(
      ({ resolution }) => resolution,
    );
  const skillTarget = (
    matches: readonly (typeof sources.skills)[number][],
  ): MarketplaceShareResolution => {
    if (matches.length !== 1) return blocked(REASONS.unavailable);
    const skill = matches[0];
    if (!skill) return blocked(REASONS.unavailable);
    const target = ownedShareTargetForEntry(
      {
        ref: { type: 'skill', sourceId: skill.sourceId, skillName: skill.name },
      },
      { ...sources, skills: [skill] },
    );
    return target
      ? { status: 'shareable', activation: { kind: 'owned', target } }
      : blocked(REASONS.unavailable);
  };

  return (entry) => {
    const ref = entry.ref;
    switch (ref.type) {
      case 'curated-plugin':
        return curatedId === undefined
          ? blocked(REASONS.unavailable)
          : pluginActivation(plugins.plugin(curatedId, ref.key), plugins);
      case 'marketplace-plugin':
        return pluginActivation(
          plugins.plugin(ref.marketplaceId, ref.pluginName),
          plugins,
        );
      case 'curated-mcp':
        return pluginActivation(plugins.mcp(ref.key), plugins);
      case 'local-mcp':
        return pluginActivation(plugins.mcp(ref.curatedKey), plugins);
      case 'mcp-server':
        return blocked(REASONS.standaloneMcp);
      case 'skill':
        return skillTarget(
          skills.get(JSON.stringify([ref.sourceId, ref.skillName])) ?? [],
        );
      case 'shared-skill': {
        const summary = sharedSkills.get(ref.skillId);
        if (summary?.canUpdate === false) return blocked(REASONS.skillOwner);
        return summary?.canUpdate === true
          ? skillTarget(remoteSkills.get(ref.skillId) ?? [])
          : blocked(REASONS.unavailable);
      }
      case 'shared-plugin': {
        const summary = sharedPlugins.get(ref.pluginId);
        if (summary?.canUpdate === false) return blocked(REASONS.pluginOwner);
        const matches =
          summary?.canUpdate === true ? pluginsSharedAs(summary.refKey) : [];
        return matches.length === 1 && matches[0]
          ? pluginActivation(matches[0], plugins)
          : blocked(REASONS.unavailable);
      }
      case 'public-share':
        return ref.shareKind === 'skill' || ref.shareKind === 'plugin'
          ? blocked(REASONS.alreadyPublic)
          : null;
      case 'local-collection':
      case 'shared-collection':
      case 'pipeline':
      case 'automation':
      case 'local-agent':
        return owned(entry);
      default:
        return null;
    }
  };
}

export function pluginShareRefKey(
  resolution: MarketplaceShareResolution | null,
): string | undefined {
  return resolution?.status === 'shareable' &&
    resolution.activation.kind === 'plugin'
    ? getShareablePluginRefKey(resolution.activation.target.pluginRef)
    : undefined;
}

export function marketplaceEntryShareState(
  entry: Pick<UnifiedPluginEntry, 'kind' | 'components'>,
  resolution: MarketplaceShareResolution | null,
): MarketplaceEntryShareState | undefined {
  const collection = collectionShareBlockedState(entry);
  if (collection) return collection;
  if (!resolution) return undefined;
  return resolution.status === 'shareable'
    ? { status: 'shareable' }
    : { status: 'blocked', reason: resolution.reason };
}

export async function refreshMarketplaceEntryShareResolution(
  entry: Pick<UnifiedPluginEntry, 'ref' | 'kind' | 'components'>,
  sources: MarketplaceShareSources,
): Promise<MarketplaceShareResolution | null> {
  const ref = entry.ref;
  const pluginEntry =
    ref.type === 'curated-plugin' ||
    ref.type === 'marketplace-plugin' ||
    ref.type === 'curated-mcp' ||
    ref.type === 'local-mcp' ||
    ref.type === 'shared-plugin';
  const skillEntry = ref.type === 'skill' || ref.type === 'shared-skill';
  if (!pluginEntry && !skillEntry)
    return createMarketplaceEntryShareResolver(sources)(entry);
  try {
    const cache = pluginEntry
      ? await window.plugins.loadMarketplacesCacheOnly()
      : null;
    const skills = skillEntry ? await window.skills.loadSkills() : null;
    if (pluginEntry && (!cache?.success || !cache.data))
      return blocked(REASONS.unavailable);
    if (skillEntry && (!skills?.success || !skills.data))
      return blocked(REASONS.unavailable);
    const sharedSkills =
      ref.type === 'shared-skill'
        ? [await window.skills.getShared(ref.skillId)]
        : sources.sharedSkills;
    const remotePlugin =
      ref.type === 'shared-plugin'
        ? await window.plugins.getShared({
            serverId: CANOPY_CLOUD_SERVER_ID,
            remoteId: ref.pluginId,
          })
        : null;
    if (
      ref.type === 'shared-plugin' &&
      (!remotePlugin?.success || !remotePlugin.data)
    )
      return blocked(REASONS.unavailable);
    const sharedPlugins = remotePlugin?.data
      ? [remotePlugin.data]
      : sources.sharedPlugins;
    return createMarketplaceEntryShareResolver({
      ...sources,
      marketplaces: cache?.data?.marketplaces ?? sources.marketplaces,
      skills: skills?.data ?? sources.skills,
      sharedSkills,
      sharedPlugins,
    })(entry);
  } catch {
    return blocked(REASONS.unavailable);
  }
}
