import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { boundedRecord } from '../../bounded-record';
import { inherentOperationErrorSchema } from '../shared';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';

export const CORE_CATALOG_INVOCABLE_INVENTORY_GRANT =
  'core.catalog.invocableInventory.manage' as const;

export const CORE_CATALOG_INVOCABLE_INVENTORY_ERROR_CODES = [
  'core.catalog.invocableInventory.chatNotFound',
  'core.catalog.invocableInventory.itemDisabled',
  'core.catalog.invocableInventory.itemUnavailable',
  'core.catalog.invocableInventory.prepareFailed',
  'core.catalog.invocableInventory.providerMismatch',
  'core.catalog.invocableInventory.unavailable',
] as const;

export type CoreCatalogInvocableInventoryErrorCode =
  (typeof CORE_CATALOG_INVOCABLE_INVENTORY_ERROR_CODES)[number];

const shortText = z.string().min(1).max(512);
const boundedText = z.string().max(4_096);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const timestampText = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid timestamp.');

const MAX_SELECTION_ITEMS = 512;
const MAX_EXTRA_DISABLED_PLUGIN_REFS = 4_096;
const MAX_EXCLUDED_SKILLS = 1_024;
const MAX_CLAUDE_PROJECT_PLUGINS = 512;
const MAX_INVENTORY_ENTRIES = 20_000;

export const InvocableInventoryProviderSchema = z.enum([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
]);

export const InvocableInventoryKindSchema = z.enum([
  'skill',
  'plugin_skill',
  'plugin_command',
  'inherited_skill',
  'inherited_command',
]);

export const InvocableInventoryEnableRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    sourceId: shortText,
    skillName: shortText,
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: shortText,
    pluginName: shortText,
  }),
  z.strictObject({
    kind: z.literal('none'),
  }),
]);

export const InvocableInventoryEntrySchema = z
  .strictObject({
    id: z.string().min(1).max(1_024),
    provider: InvocableInventoryProviderSchema,
    kind: InvocableInventoryKindSchema,
    name: shortText,
    displayName: z.string().min(1).max(1_024),
    description: boundedText,
    insertText: z.string().min(1).max(1_024),
    invocationKey: z.string().min(1).max(1_024),
    enableRef: InvocableInventoryEnableRefSchema,
    sourceName: shortText.optional(),
    requiresCodexCompatPrepare: z.boolean().optional(),
    sourceLabel: shortText.optional(),
  })
  .superRefine((entry, ctx) => {
    const valid =
      (entry.kind === 'skill' && entry.enableRef.kind === 'skill') ||
      ((entry.kind === 'plugin_skill' || entry.kind === 'plugin_command') &&
        entry.enableRef.kind === 'plugin') ||
      ((entry.kind === 'inherited_skill' ||
        entry.kind === 'inherited_command') &&
        entry.enableRef.kind === 'none');
    if (!valid) {
      ctx.addIssue({
        code: 'custom',
        path: ['enableRef'],
        message: 'Inventory row kind does not match enableRef kind.',
      });
    }
  });

export type InvocableInventoryProvider = z.infer<
  typeof InvocableInventoryProviderSchema
>;
export type InvocableInventoryKind = z.infer<
  typeof InvocableInventoryKindSchema
>;
export type InvocableInventoryEnableRef = z.infer<
  typeof InvocableInventoryEnableRefSchema
>;
export type InvocableInventoryEntry = z.infer<
  typeof InvocableInventoryEntrySchema
>;

export const InvocableInventoryPluginRefSchema = z.strictObject({
  marketplaceId: shortText,
  pluginName: shortText,
});

const InvocableSelectionSkillRefSchema = z.strictObject({
  sourceId: shortText,
  skillName: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

const InvocableSelectionPluginRefSchema = z.strictObject({
  marketplaceId: shortText,
  pluginName: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

const InvocableSelectionMcpServerRefSchema = z.strictObject({
  serverId: shortText,
  configId: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

const InvocableTryItCapabilitySchema = z.strictObject({
  kind: z.enum(['plugin', 'mcp', 'skill']),
  sourceId: shortText,
  catalogId: shortText,
  name: shortText,
});

const InvocableMcpHttpAuthTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('standalone'),
    serverId: shortText,
    configId: shortText,
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: shortText,
    pluginName: shortText,
    serverName: shortText,
  }),
]);

const InvocableMcpHttpAuthPreferenceSchema = z.strictObject({
  target: InvocableMcpHttpAuthTargetSchema,
  handler: z.enum(['canopy', 'provider', 'account']),
});

export const InvocableInventorySelectionsSchema = z.strictObject({
  unresolvedCapabilities: z
    .array(InvocableTryItCapabilitySchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  collectionIds: z.array(shortText).max(MAX_SELECTION_ITEMS),
  bundleIds: z.array(shortText).max(MAX_SELECTION_ITEMS).optional(),
  skillRefs: z.array(InvocableSelectionSkillRefSchema).max(MAX_SELECTION_ITEMS),
  pluginRefs: z
    .array(InvocableSelectionPluginRefSchema)
    .max(MAX_SELECTION_ITEMS),
  mcpServerRefs: z
    .array(InvocableSelectionMcpServerRefSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  mcpHttpAuthPreferences: z
    .array(InvocableMcpHttpAuthPreferenceSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
});

export const InvocableInventoryTombstonesSchema = z.strictObject({
  collectionIds: z.array(shortText).max(MAX_SELECTION_ITEMS).optional(),
  skillRefs: z
    .array(InvocableSelectionSkillRefSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  pluginRefs: z
    .array(InvocableSelectionPluginRefSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  mcpServerRefs: z
    .array(InvocableSelectionMcpServerRefSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
});

export const InvocableInventoryClaudeProjectScopeSchema = z.strictObject({
  projectPathHash: sha256Hex,
  enabledPlugins: boundedRecord(
    z.record(shortText, z.boolean()),
    MAX_CLAUDE_PROJECT_PLUGINS,
  ),
});

export const CatalogInvocableInventoryLoadParamsSchema = z.strictObject({
  providerType: InvocableInventoryProviderSchema.nullable(),
  allowBackgroundRebuild: z.boolean().optional(),
  includeDisabled: z.boolean().optional(),
  extraDisabledPluginRefs: z
    .array(InvocableInventoryPluginRefSchema)
    .max(MAX_EXTRA_DISABLED_PLUGIN_REFS)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogInvocableInventoryLoadResultSchema = z.strictObject({
  entries: z.array(InvocableInventoryEntrySchema).max(MAX_INVENTORY_ENTRIES),
  stale: z.boolean(),
  rebuilding: z.boolean(),
  builtAt: timestampText.optional(),
  inheritedFingerprint: sha256Hex.optional(),
  inheritedRecheckPending: z.boolean().optional(),
});

export const CatalogInvocableInventoryRefreshParamsSchema = z.strictObject({
  reason: z.string().min(1).max(128).optional(),
  force: z.boolean().optional(),
  extraDisabledPluginRefs: z
    .array(InvocableInventoryPluginRefSchema)
    .max(MAX_EXTRA_DISABLED_PLUGIN_REFS)
    .optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogInvocableInventoryRefreshResultSchema = z.strictObject({
  entries: z.array(InvocableInventoryEntrySchema).max(MAX_INVENTORY_ENTRIES),
  stale: z.boolean(),
  rebuilding: z.boolean(),
  builtAt: timestampText.optional(),
  inheritedFingerprint: sha256Hex.optional(),
});

export const CatalogInvocableInventoryResolveParamsSchema = z.strictObject({
  providerType: InvocableInventoryProviderSchema,
  entry: InvocableInventoryEntrySchema,
  selections: InvocableInventorySelectionsSchema,
  chatTombstones: InvocableInventoryTombstonesSchema.optional(),
  claudeProjectScope: InvocableInventoryClaudeProjectScopeSchema.optional(),
  extraDisabledPluginRefs: z
    .array(InvocableInventoryPluginRefSchema)
    .max(MAX_EXTRA_DISABLED_PLUGIN_REFS)
    .optional(),
  excludedSkillKeys: z.array(shortText).max(MAX_EXCLUDED_SKILLS).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogInvocableInventoryResolveResultSchema = z.strictObject({
  insertText: z.string().min(1).max(1_024),
  invocationKey: z.string().min(1).max(1_024),
});

const chatIdText = z.string().min(1).max(256);

export const CatalogInvocableInventoryChatListParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: chatIdText, worktreeId: chatIdText }),
  chatId: chatIdText,
  readWorktreeDiscovery: z.boolean(),
  providerType: InvocableInventoryProviderSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const optionText = z.string().max(65_536);

export const InvocableInventoryChatOptionSchema = z.strictObject({
  name: z.string().min(1).max(65_536),
  description: optionText.optional(),
  displayName: optionText.optional(),
  insertText: optionText.optional(),
  category: shortText.optional(),
  pluginName: shortText.optional(),
  memberName: shortText.optional(),
  section: z.enum(['discovered', 'available']),
  entryId: z.string().min(1).max(1_024).optional(),
  requiresResolution: z.literal(true).optional(),
});

export const CatalogInvocableInventoryChatListResultSchema = z.strictObject({
  commands: z
    .array(InvocableInventoryChatOptionSchema)
    .max(MAX_INVENTORY_ENTRIES),
  stale: z.boolean(),
  rebuilding: z.boolean(),
  builtAt: timestampText.optional(),
  truncated: z.literal(true).optional(),
  skippedMods: z
    .array(z.strictObject({ pluginId: shortText, reason: boundedText }))
    .max(MAX_SELECTION_ITEMS)
    .optional(),
});

export const CatalogInvocableInventoryChatResolveParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: chatIdText, worktreeId: chatIdText }),
  chatId: chatIdText,
  entryId: z.string().min(1).max(1_024),
  providerType: InvocableInventoryProviderSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogInvocableInventoryChatResolveResultSchema = z.strictObject({
  insertText: z.string().min(1).max(1_024),
  invocationKey: z.string().min(1).max(1_024),
  enable: z
    .strictObject({
      pluginSelections: InvocableInventorySelectionsSchema,
      expectedPluginSelections: InvocableInventorySelectionsSchema,
    })
    .optional(),
});

export const CatalogInvocableInventoryErrorSchema =
  inherentOperationErrorSchema(CORE_CATALOG_INVOCABLE_INVENTORY_ERROR_CODES);

export const CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.invocableInventory.load': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
      params: CatalogInvocableInventoryLoadParamsSchema,
      result: CatalogInvocableInventoryLoadResultSchema,
      error: CatalogInvocableInventoryErrorSchema,
    }),
    'core.catalog.invocableInventory.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
      params: CatalogInvocableInventoryResolveParamsSchema,
      result: CatalogInvocableInventoryResolveResultSchema,
      error: CatalogInvocableInventoryErrorSchema,
    }),
    'core.catalog.invocableInventory.chatList': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
      params: CatalogInvocableInventoryChatListParamsSchema,
      result: CatalogInvocableInventoryChatListResultSchema,
      error: CatalogInvocableInventoryErrorSchema,
    }),
    'core.catalog.invocableInventory.chatResolve': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
      params: CatalogInvocableInventoryChatResolveParamsSchema,
      result: CatalogInvocableInventoryChatResolveResultSchema,
      error: CatalogInvocableInventoryErrorSchema,
    }),
  });

export const CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.invocableInventory.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
      params: CatalogInvocableInventoryRefreshParamsSchema,
      result: CatalogInvocableInventoryRefreshResultSchema,
      error: CatalogInvocableInventoryErrorSchema,
    }),
  });

export const CORE_CATALOG_INVOCABLE_INVENTORY_OPERATIONS = [
  'core.catalog.invocableInventory.load',
  'core.catalog.invocableInventory.refresh',
  'core.catalog.invocableInventory.resolve',
  'core.catalog.invocableInventory.chatList',
  'core.catalog.invocableInventory.chatResolve',
] as const;

export type CatalogInvocableInventoryChatResolveParams = z.output<
  typeof CatalogInvocableInventoryChatResolveParamsSchema
>;
export type CatalogInvocableInventoryChatResolveResult = z.output<
  typeof CatalogInvocableInventoryChatResolveResultSchema
>;

export type CatalogInvocableInventoryChatListParams = z.output<
  typeof CatalogInvocableInventoryChatListParamsSchema
>;
export type CatalogInvocableInventoryChatListResult = z.output<
  typeof CatalogInvocableInventoryChatListResultSchema
>;

export type CatalogInvocableInventoryLoadParams = z.output<
  typeof CatalogInvocableInventoryLoadParamsSchema
>;
export type CatalogInvocableInventoryLoadResult = z.output<
  typeof CatalogInvocableInventoryLoadResultSchema
>;
export type CatalogInvocableInventoryRefreshParams = z.output<
  typeof CatalogInvocableInventoryRefreshParamsSchema
>;
export type CatalogInvocableInventoryRefreshResult = z.output<
  typeof CatalogInvocableInventoryRefreshResultSchema
>;
export type CatalogInvocableInventoryResolveParams = z.output<
  typeof CatalogInvocableInventoryResolveParamsSchema
>;
export type CatalogInvocableInventoryResolveResult = z.output<
  typeof CatalogInvocableInventoryResolveResultSchema
>;
export type InvocableInventoryClaudeProjectScope = z.output<
  typeof InvocableInventoryClaudeProjectScopeSchema
>;
