import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import { parseShareRemoteMetadata, type ShareRemoteMetadata } from '../sharing';

import type { SharedSkillDetail } from '../skills';
import type {
  ShareableClaudePluginRef,
  ShareableCodexPluginRef,
  ShareableSkillRef,
} from '../plugins';
import type { McpServerRef } from '../mcp-servers';
import type {
  PipelineDistributionMode,
  PipelinePackageRef,
  PipelinePackageSummary,
} from '../pipelines/package';

export const COLLECTION_SHARE_SCOPES = [
  'private',
  'team',
  'organization',
] as const;

export type CollectionShareScope = (typeof COLLECTION_SHARE_SCOPES)[number];

export const COLLECTION_SHARE_PATH_PREFIX =
  MARKETPLACE_PUBLIC_SHARE_PREFIXES.collection;

export function collectionSharePath(externalId: string): string {
  return `${COLLECTION_SHARE_PATH_PREFIX}/${externalId}`;
}

export const SHARED_COLLECTION_API_VERSION = 1;

export const MAX_SHARED_COLLECTION_BYTES = 1024 * 1024;

export const MCP_SHARE_BLOCKED_MESSAGE =
  'Collections with MCP server configs cannot be shared. Remove MCP servers before sharing.';

export interface SharedCollectionExternalSkillItem extends ShareableSkillRef {
  required?: boolean;
}

export type SharedCollectionExternalPluginItem = (
  | ShareableClaudePluginRef
  | ShareableCodexPluginRef
) & {
  required?: boolean;
  revision?: string;
};

export interface SharedCollectionCustomSkillDraftItem {
  type: 'custom_skill';
  clientKey: string;
  skill_name: string;
  required?: boolean;
}

export interface SharedCollectionCustomSkillItem {
  type: 'custom_skill';
  skillId: string;
  skill_name: string;
  contentHash: string;
  required?: boolean;
}

export type SharedCollectionWriteItem =
  | SharedCollectionExternalSkillItem
  | SharedCollectionExternalPluginItem
  | SharedCollectionCustomSkillDraftItem
  | SharedCollectionCustomSkillItem;

export type SharedCollectionItem =
  | SharedCollectionExternalSkillItem
  | SharedCollectionExternalPluginItem
  | SharedCollectionCustomSkillItem;

export interface SharedCollectionWriteDocument {
  version: 1;
  name: string;
  description?: string;
  items: SharedCollectionWriteItem[];
}

export interface SharedCollectionDocument {
  version: 1;
  name: string;
  description: string;
  items: SharedCollectionItem[];
}

export interface SharedCollectionCustomSkillPayload {
  clientKey: string;
  name: string;
  rawSkill: string;
}

export type CollectionShareOwner = ResourceOwner;

export interface CollectionShareActor {
  id: string;
  name: string | null;
  email: string | null;
}

export interface SharedCollectionItemCounts {
  skills: number;
  plugins: number;
  customSkills: number;
}

export interface SharedCollectionSummary {
  id: string;
  name: string;
  description: string;
  contentHash: string;
  itemCounts: SharedCollectionItemCounts;
  shareScope: CollectionShareScope;
  owner: CollectionShareOwner;
  createdBy: CollectionShareActor;
  createdAt: string;
  updatedAt: string;
  canUpdate: boolean;
  canDelete: boolean;
  publicShare?: SharedCollectionPublicShareInfo | null;
}

export interface SharedCollectionPublicShareInfo {
  externalId: string;
  pinnedContentHash: string;
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublishSharedCollectionPublicShareResponse {
  publicShare: SharedCollectionPublicShareInfo;
}

export interface SharedCollectionDetail extends SharedCollectionSummary {
  rawCollection: string;
  collection: SharedCollectionDocument;
  customSkills: SharedSkillDetail[];
  customSkillsOmitted?: true;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
}

export interface ListSharedCollectionsRequest {
  serverId: string;
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface ListSharedCollectionsResponse {
  collections: SharedCollectionSummary[];
  nextCursor?: string;
}

export interface CreateSharedCollectionRequest {
  serverId: string;
  rawCollection: string;
  customSkills?: SharedCollectionCustomSkillPayload[];
  shareScope?: CollectionShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export interface UpdateSharedCollectionRequest {
  serverId: string;
  collectionId: string;
  rawCollection: string;
  customSkills?: SharedCollectionCustomSkillPayload[];
  expectedContentHash?: string;
  shareScope?: CollectionShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export function serializeSharedCollectionForHash(
  rawCollection: string,
): string {
  return rawCollection;
}

export interface DeleteSharedCollectionRequest {
  serverId: string;
  collectionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ensureString(field: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`Collection document field "${field}" must be a string`);
  }
  return value;
}

function ensureOptionalBoolean(
  field: string,
  value: unknown,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(
      `Collection document field "${field}" must be boolean when provided`,
    );
  }
  return value;
}

export function validateSharedCollectionDocument(
  raw: unknown,
): SharedCollectionDocument {
  if (!isRecord(raw)) {
    throw new Error('Collection document must be an object');
  }
  if (raw.version !== 1) {
    throw new Error(
      `Unsupported Collection document version: ${String(raw.version)}`,
    );
  }
  const name = ensureString('name', raw.name);
  const description = ensureString('description', raw.description);
  if (!Array.isArray(raw.items)) {
    throw new Error('Collection document field "items" must be an array');
  }
  const items: SharedCollectionItem[] = [];
  const rawItems = raw.items as readonly unknown[];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item: unknown = rawItems[i];
    if (!isRecord(item)) {
      throw new Error(`Collection item #${i} must be an object`);
    }
    const required = ensureOptionalBoolean(
      `items[${i}].required`,
      item.required,
    );
    switch (item.type) {
      case 'skill': {
        if (!isRecord(item.source)) {
          throw new Error(`Collection item #${i} must have a source object`);
        }
        const skill_name = ensureString(
          `items[${i}].skill_name`,
          item.skill_name,
        );
        const sourceType = item.source.type;
        if (sourceType === 'builtin') {
          items.push({
            type: 'skill',
            source: {
              type: 'builtin',
              id: ensureString(`items[${i}].source.id`, item.source.id),
            },
            skill_name,
            ...(required !== undefined ? { required } : {}),
          });
        } else if (sourceType === 'github') {
          items.push({
            type: 'skill',
            source: {
              type: 'github',
              repo: ensureString(`items[${i}].source.repo`, item.source.repo),
            },
            skill_name,
            ...(required !== undefined ? { required } : {}),
          });
        } else {
          throw new Error(
            `Collection item #${i} has unknown source type: ${String(sourceType)}`,
          );
        }
        break;
      }
      case 'claude_plugin': {
        if (!isRecord(item.marketplace)) {
          throw new Error(
            `Collection item #${i} claude_plugin must reference a marketplace`,
          );
        }
        const marketplaceType = item.marketplace.type;
        const plugin_name = ensureString(
          `items[${i}].plugin_name`,
          item.plugin_name,
        );
        if (marketplaceType === 'github') {
          items.push({
            type: 'claude_plugin',
            marketplace: {
              type: 'github',
              repo: ensureString(
                `items[${i}].marketplace.repo`,
                item.marketplace.repo,
              ),
            },
            plugin_name,
            ...(required !== undefined ? { required } : {}),
          });
        } else if (marketplaceType === 'builtin') {
          items.push({
            type: 'claude_plugin',
            marketplace: {
              type: 'builtin',
              id: ensureString(
                `items[${i}].marketplace.id`,
                item.marketplace.id,
              ),
            },
            plugin_name,
            ...(required !== undefined ? { required } : {}),
          });
        } else {
          throw new Error(
            `Collection item #${i} claude_plugin has unknown marketplace type: ${String(marketplaceType)}`,
          );
        }
        break;
      }
      case 'codex_plugin': {
        if (!isRecord(item.marketplace)) {
          throw new Error(
            `Collection item #${i} codex_plugin must reference a marketplace`,
          );
        }
        const marketplaceType = item.marketplace.type;
        const plugin_name = ensureString(
          `items[${i}].plugin_name`,
          item.plugin_name,
        );
        if (marketplaceType === 'codex-builtin') {
          items.push({
            type: 'codex_plugin',
            marketplace: {
              type: 'codex-builtin',
              id: ensureString(
                `items[${i}].marketplace.id`,
                item.marketplace.id,
              ),
            },
            plugin_name,
            ...(required !== undefined ? { required } : {}),
          });
        } else {
          throw new Error(
            `Collection item #${i} codex_plugin has unknown marketplace type: ${String(marketplaceType)}`,
          );
        }
        break;
      }
      case 'custom_skill': {
        const skill_name = ensureString(
          `items[${i}].skill_name`,
          item.skill_name,
        );
        if (typeof item.skillId !== 'string' || item.skillId.length === 0) {
          throw new Error(
            `Collection item #${i} custom_skill must include a non-empty skillId`,
          );
        }
        if (
          typeof item.contentHash !== 'string' ||
          item.contentHash.length === 0
        ) {
          throw new Error(
            `Collection item #${i} custom_skill must include a non-empty contentHash`,
          );
        }
        items.push({
          type: 'custom_skill',
          skillId: item.skillId,
          contentHash: item.contentHash,
          skill_name,
          ...(required !== undefined ? { required } : {}),
        });
        break;
      }
      default:
        throw new Error(
          `Collection item #${i} has unknown type: ${String(item.type)}`,
        );
    }
  }
  return { version: 1, name, description, items };
}

export interface CollectionSkillRef {
  sourceId: string;
  skillName: string;
}

export interface CollectionPluginRef {
  marketplaceId: string;
  pluginName: string;
}

export type CollectionMcpRef = McpServerRef;

export interface CollectionIndexSharedSource {
  remoteId: string;
  contentHash?: string;
  fromPublicShare?: boolean;
}

export function parseCollectionIndexSharedSource(
  value: unknown,
): CollectionIndexSharedSource | undefined {
  if (
    !isRecord(value) ||
    typeof value.remoteId !== 'string' ||
    !value.remoteId.trim()
  )
    return undefined;
  return {
    remoteId: value.remoteId,
    ...(typeof value.contentHash === 'string' && value.contentHash.trim()
      ? { contentHash: value.contentHash }
      : {}),
    ...(typeof value.fromPublicShare === 'boolean'
      ? { fromPublicShare: value.fromPublicShare }
      : {}),
  };
}

export interface CollectionIndexEntry {
  id: string;
  name: string;
  description: string;
  createdAt?: string;
  updatedAt: string;
  revision?: string;
  skillCount: number;
  pluginCount: number;
  mcpServerCount: number;
  hasExistingShare?: boolean;
  remote?: ShareRemoteMetadata;
  sharedSource?: CollectionIndexSharedSource;
  hasSharedSource?: boolean;
  provenanceUnknown?: boolean;
}

export interface CollectionConfig {
  revision?: string;
  id: string;
  name: string;
  description: string;
  skills: CollectionSkillRef[];
  plugins: CollectionPluginRef[];
  mcpServers: CollectionMcpRef[];
  createdAt?: string;
  updatedAt: string;
  remote?: ShareRemoteMetadata;
  sharedSource?: {
    remoteId: string;
    fetchedAt: string;
    fromPublicShare?: boolean;
    contentHash?: string;
  };
}

export interface DuplicateLocalCollectionRequest {
  collectionId: string;
}

export interface ApplyCollectionUpdateRequest {
  collectionId: string;
  expectedRevision: string;
}

export interface ApplyCollectionUpdateResult {
  collection: CollectionConfig;
  preservedLegacyMcpRefs: boolean;
  uninstalledResourceLabels?: string[];
  keptLocalFiles?: string[];
}

export type SharedCollectionComparisonDetail = Pick<
  SharedCollectionDetail,
  'id' | 'contentHash' | 'collection'
>;

export function isLocalCollectionConfig(
  value: unknown,
): value is CollectionConfig {
  const text = (field: unknown): field is string =>
    typeof field === 'string' && field.trim().length > 0;
  if (
    !isRecord(value) ||
    !text(value.id) ||
    !text(value.name) ||
    typeof value.description !== 'string' ||
    (value.createdAt !== undefined && !text(value.createdAt)) ||
    !text(value.updatedAt) ||
    (value.revision !== undefined && !text(value.revision)) ||
    !Array.isArray(value.skills) ||
    !Array.isArray(value.plugins) ||
    !Array.isArray(value.mcpServers)
  )
    return false;
  if (
    !value.skills.every(
      (ref: unknown) =>
        isRecord(ref) && text(ref.sourceId) && text(ref.skillName),
    ) ||
    !value.plugins.every(
      (ref: unknown) =>
        isRecord(ref) && text(ref.marketplaceId) && text(ref.pluginName),
    ) ||
    !value.mcpServers.every(
      (ref: unknown) =>
        isRecord(ref) && text(ref.serverId) && text(ref.configId),
    )
  )
    return false;
  if (value.remote !== undefined && !parseShareRemoteMetadata(value.remote))
    return false;
  if (value.sharedSource !== undefined) {
    const source = value.sharedSource;
    if (
      !isRecord(source) ||
      !text(source.remoteId) ||
      !text(source.fetchedAt) ||
      (source.contentHash !== undefined && !text(source.contentHash)) ||
      (source.fromPublicShare !== undefined &&
        typeof source.fromPublicShare !== 'boolean')
    )
      return false;
  }
  return true;
}
