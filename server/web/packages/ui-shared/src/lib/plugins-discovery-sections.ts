import type { ReactNode } from 'react';
import type { UnifiedPluginEntry } from './unified-plugin-entry';

export type PluginsDiscoverySectionId =
  | 'featured'
  | 'suggested'
  | 'recommended'
  | 'curated'
  | 'apps'
  | 'installed'
  | 'marketplace'
  | 'shared-plugins'
  | 'skills'
  | 'pipelines'
  | 'automations'
  | 'collections'
  | 'agents'
  | 'project-templates'
  | 'search-results'
  | 'workflows'
  | 'plugins-and-mcp'
  | 'category-page'
  | `category-${string}`;

export interface PluginsDiscoverySection {
  id: PluginsDiscoverySectionId;
  title: string;
  entries: UnifiedPluginEntry[];
  collapsedCount?: number;
  onExpand?: () => void;
  headerActions?: ReactNode;
  emptyMessage?: string;
  showEntryTypes?: boolean;
}

export function collapsedSectionCount(
  section: PluginsDiscoverySection,
): number {
  if (section.onExpand === undefined) return 0;
  return Math.max(
    0,
    Math.min(section.collapsedCount ?? 0, section.entries.length),
  );
}

export function visibleSectionEntries(
  section: PluginsDiscoverySection,
): UnifiedPluginEntry[] {
  const collapsed = collapsedSectionCount(section);
  return collapsed === 0
    ? section.entries
    : section.entries.slice(0, section.entries.length - collapsed);
}
