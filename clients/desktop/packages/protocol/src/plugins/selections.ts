import type { McpHttpAuthPreference } from '../mcp-servers';
import type { TryItCapability } from '../try-it';
import type { SelectionRefOwner } from './selection-ref-owner';

export interface SelectionSkillRef {
  sourceId: string;
  skillName: string;
  owner?: SelectionRefOwner;
}

export interface SelectionPluginRef {
  marketplaceId: string;
  pluginName: string;
  owner?: SelectionRefOwner;
}

export interface SelectionMcpServerRef {
  serverId: string;
  configId: string;
  owner?: SelectionRefOwner;
}

export interface ChatTabPluginSelections {
  unresolvedCapabilities?: TryItCapability[];
  collectionIds: string[];
  bundleIds?: string[];
  skillRefs: SelectionSkillRef[];
  pluginRefs: SelectionPluginRef[];
  mcpServerRefs?: SelectionMcpServerRef[];
  mcpHttpAuthPreferences?: McpHttpAuthPreference[];
}

export interface PluginSelectionTombstones {
  collectionIds?: string[];
  skillRefs?: SelectionSkillRef[];
  pluginRefs?: SelectionPluginRef[];
  mcpServerRefs?: SelectionMcpServerRef[];
}

export const INHERITED_PLUGIN_DEFAULTS_VERSION = 1;

export function chatInheritsProjectDefaults(
  tab: { inheritedPluginDefaultsVersion?: number } | undefined,
): boolean {
  return (
    tab === undefined ||
    (tab.inheritedPluginDefaultsVersion ?? 0) >=
      INHERITED_PLUGIN_DEFAULTS_VERSION
  );
}
