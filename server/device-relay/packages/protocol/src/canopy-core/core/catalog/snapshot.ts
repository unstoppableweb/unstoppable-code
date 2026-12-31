import { z } from 'zod';
import { parseHarnessCompatibility } from '../../../plugins/harness-compatibility';

import { MODEL_LIBRARY_ACCESS_VALUES } from '../../../models/model-library-access';
import { CanopyWorkspaceScopeSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { McpHostServingCauseSchema } from '../integration/mcp-host-requests';

const IdSchema = z.string().min(1).max(512);
const TimestampSchema = z.iso.datetime({ offset: true });

export const CATALOG_ENTRY_KINDS = [
  'skill',
  'plugin',
  'mcp_server',
  'agent',
  'model',
  'tool',
  'collection',
] as const;

export const CatalogEntryKindSchema = z.enum(CATALOG_ENTRY_KINDS);

const ProviderSupportSchema = z.strictObject({
  claude: z.boolean(),
  codex: z.boolean(),
});

export const CATALOG_HARNESS_IDS = [
  'claude',
  'codex',
  'ollama',
  'copilot',
  'opencode',
  'antigravity',
] as const;

export type CatalogHarnessId = (typeof CATALOG_HARNESS_IDS)[number];

export const CatalogPluginMemberSchema = z.strictObject({
  kind: z.enum(['skill', 'command']),
  name: z.string().max(512),
  description: z.string().max(4096),
});

export const CatalogPluginHarnessSchema = z.strictObject({
  supported: z.boolean(),
  enabled: z.boolean(),
  installed: z.boolean(),
  members: z.array(CatalogPluginMemberSchema).max(1024),
});

export type CatalogPluginHarness = z.output<typeof CatalogPluginHarnessSchema>;

export const CatalogPluginHarnessesSchema = z.strictObject({
  claude: CatalogPluginHarnessSchema,
  codex: CatalogPluginHarnessSchema,
  ollama: CatalogPluginHarnessSchema,
  copilot: CatalogPluginHarnessSchema,
  opencode: CatalogPluginHarnessSchema,
  antigravity: CatalogPluginHarnessSchema.optional(),
});

export type CatalogPluginHarnesses = z.output<
  typeof CatalogPluginHarnessesSchema
>;

const SkillSelectionRefSchema = z.strictObject({
  sourceId: IdSchema,
  skillName: IdSchema,
});
const PluginSelectionRefSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: IdSchema,
});
const McpServerSelectionRefSchema = z.strictObject({
  serverId: IdSchema,
  configId: IdSchema,
});

export const CatalogEntryContentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    instructions: z.string().max(2_000_000).optional(),
    entrypoint: z.string().max(4096).nullable(),
    selectionRef: SkillSelectionRefSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    manifest: z.strictObject({
      name: z.string().max(256),
      version: z.string().max(128),
      capabilities: z.array(z.string().max(256)),
      dependencies: z.array(IdSchema),
      providerSupport: ProviderSupportSchema.optional(),
    }),
    harnesses: CatalogPluginHarnessesSchema.optional(),
    selectionRef: PluginSelectionRefSchema.optional(),
    uploadedFromThisDesktop: z
      .strictObject({
        sourcePluginKey: IdSchema,
        sourceMarketplaceId: IdSchema,
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('mcp_server'),
    transport: z.enum(['stdio', 'http', 'sse']),
    commandRef: IdSchema.nullable(),
    url: z.string().max(8192).nullable(),
    authIntegrationId: IdSchema.nullable(),
    connectionState: z
      .enum(['connected', 'reauth_required', 'not_connected', 'desktop_only'])
      .optional(),
    enabledTools: z.array(z.string().max(256)).nullable().optional(),
    configName: z.string().max(512).optional(),
    servedBy: z
      .strictObject({
        kind: z.literal('desktop'),
        hostId: IdSchema,
        label: z.string().max(256),
        serving: z.enum(['ready', 'unreachable', 'unknown']),
        cause: McpHostServingCauseSchema.optional(),
        message: z.string().max(300).optional(),
      })
      .optional(),
    selectionRef: McpServerSelectionRefSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('agent'),
    providerId: IdSchema,
    modelId: IdSchema.nullable(),
    systemPrompt: z.string().max(2_000_000).nullable(),
    toolIds: z.array(IdSchema),
  }),
  z.strictObject({
    kind: z.literal('model'),
    providerId: IdSchema,
    modelName: z.string().max(512),
    contextWindow: z.number().int().min(1).nullable(),
    capabilities: z.array(z.string().max(128)),
    harness: z.enum(['claude', 'codex']).optional(),
    thinkingLevels: z.array(z.string().max(128)).nullable().optional(),
    fastMode: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('tool'),
    toolName: z.string().max(256),
    inputSchema: CanopyJsonValueSchema,
    resultSchema: CanopyJsonValueSchema,
  }),
  z.strictObject({
    kind: z.literal('collection'),
    entryIds: z.array(IdSchema),
  }),
]);

export const CatalogEntrySchema = z.strictObject({
  harnessCompatibility: z
    .unknown()
    .transform(parseHarnessCompatibility)
    .optional(),
  entryId: IdSchema,
  kind: CatalogEntryKindSchema,
  name: z.string().min(1).max(512),
  description: z.string().max(4096),
  sourceLabel: z.string().max(512).optional(),
  source: z.enum(['bundled', 'user', 'workspace', 'plugin', 'remote']),
  content: CatalogEntryContentSchema,
  availability: z.enum([
    'available',
    'auth_required',
    'incompatible',
    'missing',
    'disabled',
  ]),
  revision: z.number().int().min(0),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export type CatalogEntry = z.output<typeof CatalogEntrySchema>;

export const CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION = 2;

export const CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION = 3;

export const CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION = 4;

export const CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION = 5;

export const CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION = 6;

export const CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION = 7;

export const CatalogSnapshotGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  kinds: z.array(CatalogEntryKindSchema).max(CATALOG_ENTRY_KINDS.length),
  includeUnavailable: z.boolean(),
  revision: z
    .union([
      z.literal(CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION),
      z.literal(CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION),
      z.literal(CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION),
      z.literal(CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION),
      z.literal(CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION),
      z.literal(CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION),
    ])
    .optional(),
});

const CatalogCloudModelSchema = z
  .object({
    id: IdSchema,
    label: z.string().max(512),
    provider: z.string().max(512).nullable(),
    family: z.string().max(512).nullable(),
    familyLabel: z.string().max(512).nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogCloudModelsSchema = z
  .object({
    models: z.array(CatalogCloudModelSchema),
    modelHarnesses: z.record(z.string(), z.string()),
    defaultModelId: IdSchema.nullable(),
    defaultModelBlocked: z.boolean(),
    defaultModelUnavailable: z.literal(true).optional(),
    defaultModelFallbackId: IdSchema.optional(),
    modelLibrary: z.enum(MODEL_LIBRARY_ACCESS_VALUES).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogCloudModels = z.output<typeof CatalogCloudModelsSchema>;

export const CORE_CATALOG_CAPABILITY_CATALOG_MAX_BYTES = 12 * 1024 * 1024;

export const CatalogCapabilityCatalogSchema = canopyJsonValueSchemaWithin(
  CORE_CATALOG_CAPABILITY_CATALOG_MAX_BYTES,
);
export type CatalogCapabilityCatalog = z.output<
  typeof CatalogCapabilityCatalogSchema
>;

export const CatalogSnapshotGetResultSchema = z.strictObject({
  revision: z.number().int().min(0),
  entries: z.array(CatalogEntrySchema),
  generatedAt: TimestampSchema,
  cloudModels: CatalogCloudModelsSchema.optional(),
  capabilityCatalog: CatalogCapabilityCatalogSchema.optional(),
  thisDesktopUploads: z.literal(true).optional(),
});

export const CatalogSnapshotGetErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });
