import type { InvocableInventoryEntry } from '@canopy/desktop-shared/types';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import {
  isCuratedPluginMarketplaceId,
  type MarketplaceInfo,
  type PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import {
  computePluginShareableRef,
  getShareablePluginRefKey,
  ownShareRefKeys,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import {
  shareTargetFromEnableRef,
  type ShareTarget,
  type SkillShareTarget,
} from '@canopy/desktop-shared/lib/skill-share-nudge';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import type { SelectableShareAudience } from '@canopy/ui-shared/components';

export function canShareSkill(
  skill: Pick<InstalledSkillInfo, 'custom' | 'builtIn' | 'sourceId'>,
): boolean {
  return (
    (skill.custom === true && skill.sourceId === 'custom:app') ||
    (skill.builtIn === true && skill.sourceId === 'builtin:app')
  );
}

export type ResolvedShareTarget =
  | {
      kind: 'skill';
      target: Extract<ShareTarget, { kind: 'skill' }>;
      skill: InstalledSkillInfo;
      displayName: string;
    }
  | {
      kind: 'plugin';
      target: Extract<ShareTarget, { kind: 'plugin' }>;
      pluginRef: ShareablePluginRef;
      refKeys: readonly string[];
      description: string | null;
      displayName: string;
    };

export type ShareTargetResolution =
  | { status: 'resolved'; resolved: ResolvedShareTarget }
  | { status: 'unknown' }
  | { status: 'ineligible' };

function findInstalledSkill(
  sourceId: string,
  name: string,
  installedSkills: readonly InstalledSkillInfo[],
): InstalledSkillInfo | undefined {
  return installedSkills.find(
    (skill) => skill.sourceId === sourceId && skill.name === name,
  );
}

function findPlugin(
  marketplaceId: string,
  pluginName: string,
  marketplaces: readonly MarketplaceInfo[],
): { marketplace: MarketplaceInfo; plugin: PluginInfo } | undefined {
  const marketplace = marketplaces.find((entry) => entry.id === marketplaceId);
  if (!marketplace) return undefined;
  const plugin =
    marketplace.plugins.find((entry) => entry.name === pluginName) ??
    marketplace.plugins.find(
      (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
    );
  return plugin ? { marketplace, plugin } : undefined;
}

export function resolveShareTarget(
  target: ShareTarget,
  installedSkills: readonly InstalledSkillInfo[] | null,
  marketplaces: readonly MarketplaceInfo[] | null,
): ShareTargetResolution {
  if (target.kind === 'pipeline' || target.kind === 'artifact')
    return { status: 'unknown' };
  if (target.kind === 'skill') {
    if (installedSkills === null) return { status: 'unknown' };
    const skill = findInstalledSkill(
      target.sourceId,
      target.name,
      installedSkills,
    );
    if (!skill || !canShareSkill(skill)) return { status: 'ineligible' };
    return {
      status: 'resolved',
      resolved: { kind: 'skill', target, skill, displayName: skill.name },
    };
  }
  if (marketplaces === null) return { status: 'unknown' };
  const match = findPlugin(
    target.marketplaceId,
    target.pluginName,
    marketplaces,
  );
  if (!match) return { status: 'ineligible' };
  const pluginRef = computePluginShareableRef(match.plugin, match.marketplace);
  if (!pluginRef) return { status: 'ineligible' };
  return {
    status: 'resolved',
    resolved: {
      kind: 'plugin',
      target,
      pluginRef,
      refKeys: ownShareRefKeys(match.plugin, match.marketplace),
      description: match.plugin.description?.trim() || null,
      displayName: match.plugin.displayName?.trim() || match.plugin.name,
    },
  };
}

export function shareTargetForEntry(
  entry: Pick<InvocableInventoryEntry, 'enableRef'>,
  installedSkills: readonly InstalledSkillInfo[] | null,
  marketplaces: readonly MarketplaceInfo[] | null,
): SkillShareTarget | null {
  const target = shareTargetFromEnableRef(entry.enableRef);
  if (!target) return null;
  return resolveShareTarget(target, installedSkills, marketplaces).status ===
    'resolved'
    ? target
    : null;
}

export function shareTargetForInstalledSkill(
  sourceId: string,
  skillName: string,
  installedSkills: readonly InstalledSkillInfo[] | null,
): SkillShareTarget | null {
  const target: SkillShareTarget = { kind: 'skill', sourceId, name: skillName };
  return resolveShareTarget(target, installedSkills, null).status === 'resolved'
    ? target
    : null;
}

export function pluginDisplayName(
  target: Extract<ShareTarget, { kind: 'plugin' }>,
  marketplaces: readonly MarketplaceInfo[] | null,
): string {
  const match = marketplaces
    ? findPlugin(target.marketplaceId, target.pluginName, marketplaces)
    : undefined;
  return match?.plugin.displayName?.trim() || target.pluginName;
}

export type ShareAudienceState =
  | {
      status: 'shared';
      audience?: SelectableShareAudience;
      teamName?: string | null;
    }
  | { status: 'unshared' }
  | { status: 'unknown' };

export interface ShareAudienceInputs {
  installedSkills: readonly InstalledSkillInfo[] | null;
  marketplaces: readonly MarketplaceInfo[] | null;
  sharedPlugins: readonly SharedPluginSummary[] | null;
  accountId: string | null;
  skillAudienceReady?: boolean;
}

export function shareAudienceForTarget(
  target: ShareTarget,
  inputs: ShareAudienceInputs,
): ShareAudienceState {
  if (target.kind === 'pipeline' || target.kind === 'artifact')
    return { status: 'unknown' };
  if (target.kind === 'skill') {
    if (
      inputs.installedSkills === null ||
      inputs.accountId === null ||
      inputs.skillAudienceReady === false
    )
      return { status: 'unknown' };
    const skill = findInstalledSkill(
      target.sourceId,
      target.name,
      inputs.installedSkills,
    );
    if (!skill) return { status: 'unknown' };
    const remote = skill.remote;
    if (!remote) return { status: 'unshared' };
    if (remote.publicLink) return { status: 'shared', audience: 'public' };
    if (remote.shareScope === 'team') {
      return {
        status: 'shared',
        audience: 'team',
        teamName: remote.ownerName ?? null,
      };
    }
    if (remote.shareScope === 'organization') {
      return { status: 'shared', audience: 'organization' };
    }
    return { status: 'unshared' };
  }
  if (isCuratedPluginMarketplaceId(target.marketplaceId)) {
    return { status: 'shared' };
  }
  const resolution = resolveShareTarget(target, null, inputs.marketplaces);
  if (resolution.status !== 'resolved' || resolution.resolved.kind !== 'plugin')
    return { status: 'unknown' };
  if (inputs.sharedPlugins === null || inputs.accountId === null)
    return { status: 'unknown' };
  const refKey = getShareablePluginRefKey(resolution.resolved.pluginRef);
  const { refKeys } = resolution.resolved;
  const own = inputs.sharedPlugins.filter(
    (candidate) => candidate.createdBy.id === inputs.accountId,
  );
  const existing =
    own.find((candidate) => candidate.refKey === refKey) ??
    own.find((candidate) => refKeys.includes(candidate.refKey));
  if (!existing) return { status: 'unshared' };
  if (existing.publicShare) return { status: 'shared', audience: 'public' };
  if (existing.shareScope === 'team') {
    return {
      status: 'shared',
      audience: 'team',
      teamName: existing.owner.type === 'team' ? existing.owner.name : null,
    };
  }
  if (existing.shareScope === 'organization') {
    return { status: 'shared', audience: 'organization' };
  }
  return { status: 'unshared' };
}
