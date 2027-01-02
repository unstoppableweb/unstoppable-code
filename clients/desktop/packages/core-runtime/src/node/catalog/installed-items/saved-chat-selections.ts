import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import {
  pruneInstalledItemRefs,
  pruneMarketplacePluginRefsFromValue,
} from '../../chat/history-selections';

export interface SavedChatSelectionTab {
  kind?: unknown;
  inheritedPluginDefaultsVersion?: number;
  pluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
}

export interface SavedChatSelectionRules {
  readonly version: number;
  readonly normalize: (value: unknown) => ChatTabPluginSelections;
  readonly normalizeTombstones: (
    value: unknown,
  ) => PluginSelectionTombstones | undefined;
  readonly union: (
    left: ChatTabPluginSelections,
    right: ChatTabPluginSelections,
  ) => ChatTabPluginSelections;
  readonly subtract: (
    from: ChatTabPluginSelections,
    remove: ChatTabPluginSelections,
  ) => ChatTabPluginSelections;
  readonly equal: (
    left: ChatTabPluginSelections,
    right: ChatTabPluginSelections,
  ) => boolean;
  readonly effective: (input: {
    local: ChatTabPluginSelections;
    global: ChatTabPluginSelections | undefined;
    projectTombstones: PluginSelectionTombstones | undefined;
    chatTombstones: PluginSelectionTombstones | undefined;
  }) => ChatTabPluginSelections;
}

interface LegacyInheritedLayers {
  readonly global?: ChatTabPluginSelections | undefined;
  readonly projectTombstones?: PluginSelectionTombstones | undefined;
}

function awaitsInheritedDefaults(
  tab: { kind?: unknown; inheritedPluginDefaultsVersion?: unknown },
  version: number,
): boolean {
  return (
    tab.kind !== 'file' &&
    !(
      typeof tab.inheritedPluginDefaultsVersion === 'number' &&
      tab.inheritedPluginDefaultsVersion >= version
    )
  );
}

function hasSelections(selections: ChatTabPluginSelections): boolean {
  return (
    selections.collectionIds.length > 0 ||
    selections.skillRefs.length > 0 ||
    selections.pluginRefs.length > 0 ||
    (selections.mcpServerRefs?.length ?? 0) > 0 ||
    (selections.unresolvedCapabilities?.length ?? 0) > 0
  );
}

const asTombstones = (
  selections: ChatTabPluginSelections,
): PluginSelectionTombstones => ({
  collectionIds: selections.collectionIds,
  skillRefs: selections.skillRefs,
  pluginRefs: selections.pluginRefs,
  mcpServerRefs: selections.mcpServerRefs ?? [],
});

export function pinChatToInheritedDefaults<Tab extends SavedChatSelectionTab>(
  rules: SavedChatSelectionRules,
  tab: Tab,
  projectDefaults: ChatTabPluginSelections | undefined,
  inherited: LegacyInheritedLayers = {},
): Tab | null {
  if (!awaitsInheritedDefaults(tab, rules.version)) return null;
  const next: Tab = { ...tab, inheritedPluginDefaultsVersion: rules.version };
  const defaults = rules.normalize(projectDefaults);
  if (!hasSelections(defaults)) return next;
  const own = rules.normalize(tab.pluginSelections);
  const tombstones = rules.normalizeTombstones(
    tab.disabledGlobalPluginSelections,
  );
  const had = rules.effective({
    local: own,
    global: inherited.global,
    projectTombstones: inherited.projectTombstones,
    chatTombstones: tombstones,
  });
  const stripped = rules.subtract(own, defaults);
  if (tab.pluginSelections && !rules.equal(own, stripped))
    next.pluginSelections = stripped;
  const chosenDefaults = rules.subtract(own, stripped);
  const nextTombstones = rules.normalizeTombstones(
    asTombstones(
      rules.union(
        rules.subtract(
          {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
            ...tombstones,
          },
          chosenDefaults,
        ),
        rules.subtract(defaults, had),
      ),
    ),
  );
  if (nextTombstones) next.disabledGlobalPluginSelections = nextTombstones;
  else delete next.disabledGlobalPluginSelections;
  return next;
}

export type SavedChatRemoval =
  | { readonly kind: 'item'; readonly ref: InstalledItemRef }
  | { readonly kind: 'marketplace'; readonly marketplaceId: string };

export function pruneChatSelections<Tab extends SavedChatSelectionTab>(
  tab: Tab,
  removal: SavedChatRemoval,
): Tab | null {
  const held = {
    pluginSelections: structuredClone(tab.pluginSelections),
    disabledGlobalPluginSelections: structuredClone(
      tab.disabledGlobalPluginSelections,
    ),
  };
  const changed =
    removal.kind === 'item'
      ? pruneInstalledItemRefs(held, removal.ref)
      : pruneMarketplacePluginRefsFromValue(held, removal.marketplaceId);
  if (!changed) return null;
  return {
    ...tab,
    ...(held.pluginSelections && { pluginSelections: held.pluginSelections }),
    ...(held.disabledGlobalPluginSelections && {
      disabledGlobalPluginSelections: held.disabledGlobalPluginSelections,
    }),
  };
}
