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

/** Which agent harnesses a plugin's content supports. */
const ProviderSupportSchema = z.strictObject({
  claude: z.boolean(),
  codex: z.boolean(),
});

/** The agent harnesses a chat can run (CAN-6034). */
export const CATALOG_HARNESS_IDS = [
  'claude',
  'codex',
  'ollama',
  'copilot',
  'opencode',
  'antigravity',
] as const;

export type CatalogHarnessId = (typeof CATALOG_HARNESS_IDS)[number];

/** A skill or command a plugin brings to one harness. */
export const CatalogPluginMemberSchema = z.strictObject({
  kind: z.enum(['skill', 'command']),
  name: z.string().max(512),
  description: z.string().max(4096),
});

/**
 * What one harness gets from a plugin. `supported`: the plugin has content
 * that harness can load. `enabled`: false when the person turned off that
 * harness's compatibility mode for the plugin. `installed`: the content that
 * harness loads is present on the serving host; the web core reports it true
 * for the harnesses it runs, because the cloud runtime installs a plugin on
 * demand. `members`: the skills and commands that harness sees.
 */
export const CatalogPluginHarnessSchema = z.strictObject({
  supported: z.boolean(),
  enabled: z.boolean(),
  installed: z.boolean(),
  members: z.array(CatalogPluginMemberSchema).max(1024),
});

export type CatalogPluginHarness = z.output<typeof CatalogPluginHarnessSchema>;

/**
 * One entry per harness, so a client never reads a missing one as unknown.
 * `antigravity` (CAN-6684) is optional only so hosts built before it still
 * parse: a reader treats its absence as unsupported, never as supported.
 */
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

/**
 * The selection ref an entry id was built from, so a client can write a
 * selection without splitting the id (a ref part may hold `/`).
 */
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
    /** Omitted when the catalog holds no body; never an empty string. */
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
    /** Per-harness support, install state and members (CAN-6034). */
    harnesses: CatalogPluginHarnessesSchema.optional(),
    selectionRef: PluginSelectionRefSchema.optional(),
    /**
     * A cloud plugin the calling desktop uploaded (CAN-6725): its local
     * name and the local marketplace it came from, as that desktop sent
     * them. Only at `core.catalog.snapshot.get` revision 4 or later, only
     * to that desktop's own connection; it never names the desktop.
     */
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
    /** Null when the server has no public URL. */
    url: z.string().max(8192).nullable(),
    authIntegrationId: IdSchema.nullable(),
    connectionState: z
      .enum(['connected', 'reauth_required', 'not_connected', 'desktop_only'])
      .optional(),
    /** Null enables every tool; `[]` disables them all. */
    enabledTools: z.array(z.string().max(256)).nullable().optional(),
    /** The server configuration's own name, when the catalog lists one per configuration. */
    configName: z.string().max(512).optional(),
    /**
     * A server one of the account's desktops serves (CAN-6659), apart from
     * its connection state: which desktop, and whether it can serve it now.
     */
    servedBy: z
      .strictObject({
        kind: z.literal('desktop'),
        hostId: IdSchema,
        label: z.string().max(256),
        serving: z.enum(['ready', 'unreachable', 'unknown']),
        cause: McpHostServingCauseSchema.optional(),
        message: z.string().max(300).optional(),
      })
      // Only at `core.catalog.snapshot.get` revision 3.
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
    /** Absent or null: unknown. `[]`: the model does not think. */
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
  /** Served only to snapshot callers requesting revision 5 or later. */
  harnessCompatibility: z
    .unknown()
    .transform(parseHarnessCompatibility)
    .optional(),
  entryId: IdSchema,
  kind: CatalogEntryKindSchema,
  name: z.string().min(1).max(512),
  description: z.string().max(4096),
  /**
   * What the entry comes from, as a person reads it: a skill's source, a
   * plugin's marketplace, an MCP configuration's server.
   */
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

/**
 * `core.catalog.snapshot.get`'s minor schema revision (CAN-6093): a caller
 * that sends it and asks for models also gets the hosted model catalog as
 * `cloudModels`. Only the web core advertises it.
 */
export const CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION = 2;

/**
 * Revision 3 (CAN-6659): an `mcp_server` entry may also carry `servedBy`.
 * Readers before it parse `mcp_server` strictly, so only a caller that sends
 * revision 3 gets the field; revision 2 and below read as they did.
 */
export const CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION = 3;

/**
 * Revision 4 (CAN-6725): everything revision 3 carries, and for a desktop's
 * own connection, `uploadedFromThisDesktop` on the plugins it uploaded and
 * `thisDesktopUploads` on the result. Readers before it parse `plugin` and
 * the result strictly, so only a caller that sends revision 4 or later gets them.
 */
export const CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION = 4;

/**
 * Revision 5 (CAN-6807): everything revision 4 carries, and each entry may
 * carry optional derived `harnessCompatibility` without changing harness
 * availability. Only a caller that sends revision 5 gets it.
 */
export const CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION = 5;

/**
 * Revision 6: everything revision 5 carries, and the model rows may include
 * the caller's own-key `byok/` models (`funding: 'provider-key'`). A reader
 * before it would show one as an ordinary credits model, so only a caller
 * that sends revision 6 gets them.
 */
export const CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION = 6;

/**
 * Revision 7 (CAN-6924): everything revision 6 carries, and a caller that
 * asks for a capability kind also gets the hosted capability catalog as
 * `capabilityCatalog`. Only the web core advertises it.
 */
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

/** One model row of the hosted catalog; its other fields pass as sent. */
const CatalogCloudModelSchema = z
  .object({
    id: IdSchema,
    label: z.string().max(512),
    provider: z.string().max(512).nullable(),
    family: z.string().max(512).nullable(),
    familyLabel: z.string().max(512).nullable(),
  })
  .catchall(CanopyJsonValueSchema);

/**
 * The hosted model catalog at revision 2 (CAN-6093): exactly what
 * `GET /api/cloud/models` sends for the same caller and owner scope, from the
 * route's own loader: the models with their library, funding and fast-mode
 * fields, and the owner's default model with its blocked, unavailable and
 * fallback state.
 */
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

/** The most a revision 7 `capabilityCatalog` may take as UTF-8 JSON. */
export const CORE_CATALOG_CAPABILITY_CATALOG_MAX_BYTES = 12 * 1024 * 1024;

/**
 * The hosted capability catalog at revision 7 (CAN-6924): exactly what
 * `GET /api/cloud/capabilities/catalog` sends for the same caller and
 * workspace, from the route's own loader, passed as sent. Bounded as a
 * whole, under the web core's 16 MiB message, rather than per row: one
 * plugin's member inventory can pass any per-value bound.
 */
export const CatalogCapabilityCatalogSchema = canopyJsonValueSchemaWithin(
  CORE_CATALOG_CAPABILITY_CATALOG_MAX_BYTES,
);
export type CatalogCapabilityCatalog = z.output<
  typeof CatalogCapabilityCatalogSchema
>;

export const CatalogSnapshotGetResultSchema = z.strictObject({
  /**
   * An opaque tag: an equal revision means the same catalog. Compare it for
   * equality only, never order by it; a content tag can repeat or move back.
   */
  revision: z.number().int().min(0),
  entries: z.array(CatalogEntrySchema),
  generatedAt: TimestampSchema,
  /** Only on revision 2 with models asked for, from the web core. */
  cloudModels: CatalogCloudModelsSchema.optional(),
  /** Only on revision 7 with a capability kind asked for, from the web core. */
  capabilityCatalog: CatalogCapabilityCatalogSchema.optional(),
  /**
   * Revision 4, for a desktop's own connection: the plugins it uploaded carry
   * `uploadedFromThisDesktop`, so one without it was not uploaded from it.
   * Absent, nothing says which plugins came from this desktop.
   */
  thisDesktopUploads: z.literal(true).optional(),
});

/** The snapshot declares no operation-specific codes. */
export const CatalogSnapshotGetErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });
