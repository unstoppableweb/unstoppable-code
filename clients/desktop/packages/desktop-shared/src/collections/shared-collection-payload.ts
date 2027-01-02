import {
  MCP_SHARE_BLOCKED_MESSAGE,
  type SharedCollectionCustomSkillPayload,
  type SharedCollectionDetail,
  type SharedCollectionWriteDocument,
  type SharedCollectionWriteItem,
} from '@canopy/protocol/collections';
import type {
  CollectionConfig,
  CollectionSkillRef,
  CollectionPluginRef,
} from '../types/collections';
import type { InstalledSkillInfo } from '../types/skills';
import type { ShareablePluginSource } from '../types/plugin-refs';
import {
  BUILTIN_PLUGIN_MARKETPLACE_SOURCE_URL,
  isBuiltInPluginMarketplaceId,
  type PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import {
  listedPluginName,
  parseShareableGitHubSource,
  type SharedPluginRow,
} from '@canopy/execution-engine/plugin-refs';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';

export { MCP_SHARE_BLOCKED_MESSAGE };

export interface EditableExternalSkillItem {
  kind: 'external_skill';
  source: ShareablePluginSource;
  skillName: string;
  required?: boolean;
}

export interface EditableExternalPluginItem {
  kind: 'external_plugin';
  marketplace: ShareablePluginSource;
  pluginName: string;
  required?: boolean;
}

export interface EditableLinkedCustomSkillItem {
  kind: 'linked_custom_skill';
  skillId: string;
  skillName: string;
  contentHash: string;
  required?: boolean;
}

export interface EditableDraftCustomSkillItem {
  kind: 'draft_custom_skill';
  clientKey: string;
  localSkillId: string;
  skillName: string;
  required?: boolean;
}

export type EditableCollectionItem =
  | EditableExternalSkillItem
  | EditableExternalPluginItem
  | EditableLinkedCustomSkillItem
  | EditableDraftCustomSkillItem;

export interface EditableSharedCollection {
  remoteId: string;
  name: string;
  description: string;
  items: EditableCollectionItem[];
}

export interface HydrationWarning {
  index: number;
  message: string;
}

export interface HydratedEditableSharedCollection {
  editable: EditableSharedCollection;
  warnings: HydrationWarning[];
}

export function hydrateEditableSharedCollection(
  detail: SharedCollectionDetail,
): HydratedEditableSharedCollection {
  const warnings: HydrationWarning[] = [];
  const items: EditableCollectionItem[] = [];

  detail.collection.items.forEach((item, index) => {
    const required = item.required;
    switch (item.type) {
      case 'skill': {
        items.push({
          kind: 'external_skill',
          source: item.source,
          skillName: item.skill_name,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      case 'claude_plugin': {
        items.push({
          kind: 'external_plugin',
          marketplace: item.marketplace,
          pluginName: item.plugin_name,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      case 'custom_skill': {
        items.push({
          kind: 'linked_custom_skill',
          skillId: item.skillId,
          skillName: item.skill_name,
          contentHash: item.contentHash,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      default: {
        const unknownItem = item as { type?: unknown };
        const rawType = unknownItem.type;
        const typeLabel =
          typeof rawType === 'string' && rawType.length > 0
            ? rawType
            : '(missing)';
        warnings.push({
          index,
          message: `Item #${index} has unknown type "${typeLabel}".`,
        });
      }
    }
  });

  return {
    editable: {
      remoteId: detail.id,
      name: detail.collection.name,
      description: detail.collection.description,
      items,
    },
    warnings,
  };
}

export interface SharedCollectionConversionInput {
  name: string;
  description: string;
  items: EditableCollectionItem[];
  customSkillReader: (localSkillId: string) => Promise<string>;
}

export interface SharedCollectionConversionResult {
  rawCollection: string;
  customSkills: SharedCollectionCustomSkillPayload[];
  document: SharedCollectionWriteDocument;
}

export async function buildSharedCollectionPayload(
  input: SharedCollectionConversionInput,
): Promise<SharedCollectionConversionResult> {
  const writeItems: SharedCollectionWriteItem[] = [];
  const customSkills: SharedCollectionCustomSkillPayload[] = [];
  const seenClientKeys = new Set<string>();

  for (const item of input.items) {
    const required = item.required;
    switch (item.kind) {
      case 'external_skill': {
        writeItems.push({
          type: 'skill',
          source: item.source,
          skill_name: item.skillName,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      case 'external_plugin': {
        writeItems.push({
          type: 'claude_plugin',
          marketplace: item.marketplace,
          plugin_name: item.pluginName,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      case 'linked_custom_skill': {
        writeItems.push({
          type: 'custom_skill',
          skillId: item.skillId,
          skill_name: item.skillName,
          contentHash: item.contentHash,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      case 'draft_custom_skill': {
        if (seenClientKeys.has(item.clientKey)) {
          throw new Error(
            `Duplicate clientKey "${item.clientKey}" — every draft custom skill item must have a unique clientKey.`,
          );
        }
        seenClientKeys.add(item.clientKey);
        const rawSkill = await input.customSkillReader(item.localSkillId);
        writeItems.push({
          type: 'custom_skill',
          clientKey: item.clientKey,
          skill_name: item.skillName,
          ...(required !== undefined ? { required } : {}),
        });
        customSkills.push({
          clientKey: item.clientKey,
          name: item.skillName,
          rawSkill,
        });
        break;
      }
    }
  }

  const document: SharedCollectionWriteDocument = {
    version: 1,
    name: input.name,
    description: input.description,
    items: writeItems,
  };

  return {
    rawCollection: JSON.stringify(document),
    customSkills,
    document,
  };
}

export interface ConvertLocalCollectionInput {
  config: CollectionConfig;
  installedSkills: InstalledSkillInfo[];
  marketplaces: ReadonlyArray<CollectionShareMarketplace>;
  plugins?: PluginInfo[];
  generateClientKey?: () => string;
}

export interface ConvertLocalCollectionResult {
  editable: EditableSharedCollection;
  environmentRequirements: PipelinePackageEnvironmentRequirement[];
}

export function convertLocalCollectionToEditable(
  input: ConvertLocalCollectionInput,
): ConvertLocalCollectionResult {
  const generator =
    input.generateClientKey ??
    ((): string => {
      const crypto =
        typeof globalThis !== 'undefined'
          ? (globalThis as { crypto?: Crypto }).crypto
          : undefined;
      if (crypto && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
      return `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    });

  const items: EditableCollectionItem[] = [];

  for (const skillRef of input.config.skills) {
    items.push(skillRefToEditable(skillRef, input.installedSkills, generator));
  }
  for (const pluginRef of input.config.plugins) {
    items.push(pluginRefToEditable(pluginRef, input.marketplaces));
  }

  return {
    editable: {
      remoteId: '',
      name: input.config.name,
      description: input.config.description,
      items,
    },
    environmentRequirements: (input.config.mcpServers ?? []).map((server) => ({
      id: `mcp:${server.serverId}`,
      kind: 'mcp',
      displayName: server.serverId,
      required: true,
      affectedSteps: [],
      setupHint: `Connect ${server.serverId} in Settings.`,
    })),
  };
}

function skillRefToEditable(
  ref: CollectionSkillRef,
  installedSkills: InstalledSkillInfo[],
  generateClientKey: () => string,
): EditableCollectionItem {
  const skill = installedSkills.find(
    (candidate) =>
      candidate.sourceId === ref.sourceId && candidate.name === ref.skillName,
  );
  if (!skill) {
    throw new Error(
      `Cannot share Collection: skill "${ref.sourceId}/${ref.skillName}" is not installed locally.`,
    );
  }

  if (
    (skill.custom === true && skill.sourceId === 'custom:app') ||
    skill.sourceId.startsWith('local:')
  ) {
    return {
      kind: 'draft_custom_skill',
      clientKey: generateClientKey(),
      localSkillId: `${skill.sourceId}/${skill.name}`,
      skillName: skill.name,
    };
  }

  const shareableSource = skill.shareableSource;
  if (!shareableSource) {
    throw new Error(
      `Cannot share Collection: skill "${skill.name}" has no shareable source (e.g. a local-filesystem install).`,
    );
  }

  return {
    kind: 'external_skill',
    source: shareableSource,
    skillName: skill.name,
  };
}

export interface CollectionShareMarketplace {
  readonly id: string;
  readonly sourceUrl: string;
  readonly plugins?: readonly SharedPluginRow[];
}

function pluginRefToEditable(
  ref: CollectionPluginRef,
  marketplaces: ReadonlyArray<CollectionShareMarketplace>,
): EditableCollectionItem {
  const marketplace = marketplaces.find(
    (candidate) => candidate.id === ref.marketplaceId,
  );
  if (!marketplace) {
    throw new Error(
      `Cannot share Collection: marketplace for plugin "${ref.pluginName}" is not installed locally.`,
    );
  }
  const row = marketplace.plugins?.find(({ name }) => name === ref.pluginName);
  const pluginName =
    row === undefined
      ? ref.pluginName
      : listedPluginName(row).trim() || ref.pluginName;
  if (
    isBuiltInPluginMarketplaceId(marketplace.id) ||
    marketplace.sourceUrl === BUILTIN_PLUGIN_MARKETPLACE_SOURCE_URL
  ) {
    return {
      kind: 'external_plugin',
      marketplace: { type: 'builtin', id: 'app' },
      pluginName,
    };
  }
  const repo = parseShareableGitHubSource(marketplace.sourceUrl);
  if (!repo) {
    throw new Error(
      `Cannot share Collection: plugin "${ref.pluginName}" is hosted on an unsupported marketplace.`,
    );
  }
  return {
    kind: 'external_plugin',
    marketplace: { type: 'github', repo },
    pluginName,
  };
}

export function rehydrateAfterSave(
  detail: SharedCollectionDetail,
): EditableSharedCollection {
  return hydrateEditableSharedCollection(detail).editable;
}
