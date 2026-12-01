import {
  WORKSPACE_TEMPLATE_SHARE_LABEL,
  WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL,
} from '@canopy/protocol';
import type { UnifiedEntryKind } from '@canopy/protocol/unified-entry';
import type { UnifiedPluginEntry } from '@canopy/ui-shared';
import {
  WORKFLOW_ITEM_LABEL,
  WORKFLOW_ITEM_LABEL_PLURAL,
} from '@canopy/ui-shared/lib/workflow-labels';
import {
  MODEL_PRESET_LABEL,
  MODEL_PRESET_LABEL_PLURAL,
} from '@canopy/ui-shared/lib/model-preset-labels';
import type {
  PublicShareDirectoryItem,
  PublicShareDirectoryKind,
} from '@/lib/public-share-directory';

/**
 * Every kind the public Marketplace lists. Collections come from their own
 * directory lane (`listPublicCollectionShareDirectory`), so they are a kind
 * of this surface without being a `PublicShareDirectoryKind`.
 */
export type PublicShareEntryKind = PublicShareDirectoryKind | 'collection';

/** A directory row of any listed kind. */
export type PublicShareEntryItem = Omit<PublicShareDirectoryItem, 'kind'> & {
  kind: PublicShareEntryKind;
};

const ENTRY_KINDS: Record<PublicShareEntryKind, UnifiedEntryKind> = {
  plugin: 'plugin',
  skill: 'skill',
  pipeline: 'pipeline',
  blueprint: 'blueprint',
  agent: 'agent',
  automation: 'automation',
  collection: 'collection',
};

export const PUBLIC_SHARE_KIND_LABELS: Record<
  PublicShareEntryKind,
  { singular: string; plural: string }
> = {
  plugin: { singular: 'Plugin', plural: 'Plugins' },
  skill: { singular: 'Skill', plural: 'Skills' },
  pipeline: {
    singular: WORKFLOW_ITEM_LABEL,
    plural: WORKFLOW_ITEM_LABEL_PLURAL,
  },
  blueprint: {
    singular: WORKSPACE_TEMPLATE_SHARE_LABEL,
    plural: WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL,
  },
  agent: { singular: MODEL_PRESET_LABEL, plural: MODEL_PRESET_LABEL_PLURAL },
  automation: {
    singular: WORKFLOW_ITEM_LABEL,
    plural: WORKFLOW_ITEM_LABEL_PLURAL,
  },
  collection: { singular: 'Collection', plural: 'Collections' },
};

export function publicShareEntry(
  item: PublicShareEntryItem,
  state: UnifiedPluginEntry['state'] = 'available',
): UnifiedPluginEntry {
  const externalId = item.externalId ?? item.sharePath.split('/').pop() ?? '';
  return {
    id: `public-share:${item.kind}:${externalId}`,
    kind: ENTRY_KINDS[item.kind],
    name: item.name,
    description: item.description,
    origin: 'shared',
    state,
    recommended: item.curated === true,
    categories: [],
    ...(item.authorUsername ? { authorName: `@${item.authorUsername}` } : {}),
    typeLabel: PUBLIC_SHARE_KIND_LABELS[item.kind].singular,
    sourceLabel: item.sourceLabel ?? 'Shared',
    components: { skills: 0, mcpServers: 0, commands: 0, agents: 0 },
    providerSupport: { claude: true, codex: true },
    ref: {
      type: 'public-share',
      shareKind: item.kind,
      externalId,
      sharePath: item.sharePath,
    },
  };
}
