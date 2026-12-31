import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CanopyJsonValueSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

/*
 * S8 (CAN-3166): plugin and marketplace read operations and the marketplace
 * operation-progress stream under `core.catalog.*`. Kept in its own module so
 * sibling write-operation work (S9) merges without contention.
 */

const IdSchema = z.string().min(1).max(512);
const CatalogNameSchema = z.string().min(1).max(256);
const PathTextSchema = z.string().max(4096);
const NonEmptyPathTextSchema = z.string().min(1).max(4096);

export const CATALOG_PLUGIN_OPERATION_KINDS = [
  'load',
  'refresh',
  'add',
  'update',
  'remove',
  'install-built-in-plugin',
] as const;

export const CATALOG_PLUGIN_OPERATION_STATUSES = [
  'running',
  'complete',
  'error',
] as const;

export const CATALOG_PLUGIN_PROVIDER_TYPES = [
  'claude',
  'codex',
  'ollama',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
] as const;

export const CatalogPluginOperationKindSchema = z.enum(
  CATALOG_PLUGIN_OPERATION_KINDS,
);
export const CatalogPluginOperationStatusSchema = z.enum(
  CATALOG_PLUGIN_OPERATION_STATUSES,
);
export const CatalogPluginProviderTypeSchema = z.enum(
  CATALOG_PLUGIN_PROVIDER_TYPES,
);

// ---- Shareable / Portable Plugin Refs ----

const ShareableBuiltinSourceSchema = z.strictObject({
  type: z.literal('builtin'),
  id: z.string().min(1).max(256),
});

const ShareableGitHubSourceSchema = z.strictObject({
  type: z.literal('github'),
  repo: z.string().min(1).max(512),
});

export const CatalogShareablePluginSourceSchema = z.discriminatedUnion('type', [
  ShareableBuiltinSourceSchema,
  ShareableGitHubSourceSchema,
]);

const ShareableCodexBuiltinMarketplaceSourceSchema = z.strictObject({
  type: z.literal('codex-builtin'),
  id: z.string().min(1).max(256),
});

/**
 * CAN-10044: the commit a portable plugin ref may name, a full lower-case
 * SHA. Only a GitHub marketplace's plugin can carry one; on any other ref it
 * is refused, never dropped. Each schema that reads a pin builds its `plugin`
 * and `claude_plugin` variants from these (the catalog's, the capability
 * setup's and a shared Agent's).
 */
export const PortablePluginRevisionSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .optional();

/** Whether a ref names a commit only on a GitHub marketplace (CAN-10044). */
export function githubOnlyPluginRevision(ref: {
  readonly marketplace: { readonly type: string };
  readonly revision?: string;
}): boolean {
  return ref.revision === undefined || ref.marketplace.type === 'github';
}

export const GITHUB_ONLY_PLUGIN_REVISION = {
  message: 'Only a GitHub marketplace plugin can name a commit',
};

export const CatalogShareablePluginRefSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('skill'),
    source: CatalogShareablePluginSourceSchema,
    skill_name: CatalogNameSchema,
  }),
  z
    .strictObject({
      type: z.literal('plugin'),
      marketplace: CatalogShareablePluginSourceSchema,
      plugin_name: CatalogNameSchema,
      revision: PortablePluginRevisionSchema,
    })
    .refine(githubOnlyPluginRevision, GITHUB_ONLY_PLUGIN_REVISION),
  z
    .strictObject({
      type: z.literal('claude_plugin'),
      marketplace: CatalogShareablePluginSourceSchema,
      plugin_name: CatalogNameSchema,
      revision: PortablePluginRevisionSchema,
    })
    .refine(githubOnlyPluginRevision, GITHUB_ONLY_PLUGIN_REVISION),
  z.strictObject({
    type: z.literal('codex_plugin'),
    marketplace: ShareableCodexBuiltinMarketplaceSourceSchema,
    plugin_name: CatalogNameSchema,
  }),
]);
export type CatalogShareablePluginRef = z.output<
  typeof CatalogShareablePluginRefSchema
>;

export const CatalogPluginEnableRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    sourceId: IdSchema,
    skillName: CatalogNameSchema,
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: IdSchema,
    pluginName: CatalogNameSchema,
  }),
]);
export type CatalogPluginEnableRef = z.output<
  typeof CatalogPluginEnableRefSchema
>;

// ---- Marketplaces Load / LoadCacheOnly ----

const CatalogPluginMarketplaceRecordSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    sourceType: z.string(),
    sourceUrl: z.string(),
    pluginCount: z.number().int().min(0),
    plugins: z.array(
      z
        .object({
          name: z.string(),
          marketplaceId: z.string(),
          sourcePath: z.string(),
        })
        .catchall(CanopyJsonValueSchema),
    ),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogPluginsCacheSchema = z
  .object({
    version: z.literal(2),
    lastRefreshed: z.string(),
    lastProviderRefreshAt: z.string().optional(),
    marketplaces: z.array(CatalogPluginMarketplaceRecordSchema),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogPluginsCache = z.output<typeof CatalogPluginsCacheSchema>;

export const CatalogPluginMarketplacesLoadParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogPluginMarketplacesLoadResultSchema = z.strictObject({
  cache: CatalogPluginsCacheSchema,
  /**
   * True when the cache is absent or has never been refreshed, so the desktop
   * host must perform a provider refresh in process.
   */
  needsRefresh: z.boolean(),
});
export type CatalogPluginMarketplacesLoadResult = z.output<
  typeof CatalogPluginMarketplacesLoadResultSchema
>;

export const CatalogPluginMarketplacesLoadCacheOnlyParamsSchema =
  z.strictObject({
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });

export const CatalogPluginMarketplacesLoadCacheOnlyResultSchema =
  z.strictObject({
    cache: CatalogPluginsCacheSchema,
  });
export type CatalogPluginMarketplacesLoadCacheOnlyResult = z.output<
  typeof CatalogPluginMarketplacesLoadCacheOnlyResultSchema
>;

// ---- Read Component ----

/**
 * Portable target identifying a registered plugin or marketplace root without
 * placing host-local filesystem paths in the protocol DTO. The daemon resolves
 * the target against its canonical cache and enforces trusted-root containment.
 */
export const CatalogPluginComponentTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('marketplace'),
    marketplaceId: CatalogNameSchema,
    provider: z.enum(['primary', 'claude', 'codex']).optional(),
    relativePluginDir: PathTextSchema,
  }),
  z.strictObject({
    kind: z.literal('plugin-facet'),
    marketplaceId: CatalogNameSchema,
    pluginName: CatalogNameSchema,
    facet: z.enum(['claude', 'codex', 'codexCompatibility']),
    rootField: z
      .enum(['installLocation', 'cachePath', 'sourcePath'])
      .optional(),
    relativePluginDir: PathTextSchema,
  }),
  z.strictObject({
    kind: z.literal('plugin-cache'),
    relativePluginDir: PathTextSchema,
  }),
]);
export type CatalogPluginComponentTarget = z.output<
  typeof CatalogPluginComponentTargetSchema
>;

export const CatalogPluginComponentReadParamsSchema = z.strictObject({
  target: CatalogPluginComponentTargetSchema,
  componentFile: NonEmptyPathTextSchema,
  mode: z.literal('catalog-checkout').optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogPluginComponentReadParams = z.output<
  typeof CatalogPluginComponentReadParamsSchema
>;

export const CatalogPluginComponentReadResultSchema = z.strictObject({
  frontmatter: z.record(z.string(), CanopyJsonValueSchema),
  body: z.string(),
  truncated: z.literal(true).optional(),
});
export type CatalogPluginComponentReadResult = z.output<
  typeof CatalogPluginComponentReadResultSchema
>;

// ---- Preview Manifest ----

const CatalogPluginManifestPreviewMcpServerSchema = z.discriminatedUnion(
  'type',
  [
    z.strictObject({
      name: z.string(),
      type: z.literal('http'),
      url: z.string(),
    }),
    z.strictObject({
      name: z.string(),
      type: z.literal('command'),
      command: z.string(),
      args: z.array(z.string()).optional(),
    }),
  ],
);

const CatalogPluginManifestPreviewSchema = z
  .object({
    compatibility: z.record(z.string(), CanopyJsonValueSchema).optional(),
    partial: z.literal(true).optional(),
    skills: z.array(z.string()),
    commands: z.array(z.string()),
    agents: z.array(z.string()),
    apps: z.array(z.string()).optional(),
    rootApp: z.boolean().optional(),
    mods: z.array(z.string()).optional(),
    lspServers: z.array(z.string()).optional(),
    hooks: z.boolean(),
    mcpServers: z.boolean(),
    mcpServerNames: z.array(z.string()),
    mcpServerEndpoints: z
      .array(CatalogPluginManifestPreviewMcpServerSchema)
      .optional(),
    readme: z
      .strictObject({
        body: z.string(),
        truncated: z.boolean().optional(),
      })
      .optional(),
    descriptions: z.record(z.string(), z.string()).optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogPluginManifestPreviewParamsSchema = z.strictObject({
  marketplaceId: CatalogNameSchema,
  pluginName: CatalogNameSchema,
  retry: z.boolean().optional(),
  /**
   * CAN-10045: preview the plugin at this commit (40 lower-case hex), never
   * at HEAD. A plugin hosted in its marketplace can't be read at a commit.
   */
  revision: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogPluginManifestPreviewParams = z.output<
  typeof CatalogPluginManifestPreviewParamsSchema
>;

export const CatalogPluginManifestPreviewResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      preview: CatalogPluginManifestPreviewSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.enum([
        'unsupported_source',
        'not_found',
        'rate_limited',
        'unavailable',
      ]),
      /**
       * True when the listing names an uncloned remote GitHub repository that
       * requires an outbound preview fetch gated by the host's egress policy.
       */
      remotePreviewRequired: z.literal(true).optional(),
    }),
  ],
);
export type CatalogPluginManifestPreviewResult = z.output<
  typeof CatalogPluginManifestPreviewResultSchema
>;

// ---- Resolve Portable Refs ----

export const CATALOG_PLUGIN_PORTABLE_REFS_MAX = 500;

export const CatalogPluginPortableRefsResolveParamsSchema = z.strictObject({
  refs: z
    .array(CatalogShareablePluginRefSchema)
    .max(CATALOG_PLUGIN_PORTABLE_REFS_MAX),
  providerType: CatalogPluginProviderTypeSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogPluginPortableRefsResolveParams = z.output<
  typeof CatalogPluginPortableRefsResolveParamsSchema
>;

export const CatalogPluginSelectionsSchema = z.strictObject({
  collectionIds: z.array(IdSchema),
  skillRefs: z.array(
    z.strictObject({
      sourceId: IdSchema,
      skillName: CatalogNameSchema,
    }),
  ),
  pluginRefs: z.array(
    z.strictObject({
      marketplaceId: IdSchema,
      pluginName: CatalogNameSchema,
    }),
  ),
  mcpServerRefs: z.array(
    z.strictObject({
      serverId: IdSchema,
      configId: IdSchema,
    }),
  ),
});

export const CatalogPluginPortableRefsResolveResultSchema = z.strictObject({
  selections: CatalogPluginSelectionsSchema,
  unresolved: z.array(
    z.strictObject({
      ref: CatalogShareablePluginRefSchema,
      displayName: z.string(),
      displaySource: z.string(),
    }),
  ),
});
export type CatalogPluginPortableRefsResolveResult = z.output<
  typeof CatalogPluginPortableRefsResolveResultSchema
>;

// ---- Resolve Portable Enable Ref ----

export const CatalogPluginPortableEnableRefResolveParamsSchema = z.strictObject(
  {
    enableRef: CatalogPluginEnableRefSchema,
    providerType: CatalogPluginProviderTypeSchema.optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  },
);
export type CatalogPluginPortableEnableRefResolveParams = z.output<
  typeof CatalogPluginPortableEnableRefResolveParamsSchema
>;

export const CatalogPluginPortableEnableRefResolveResultSchema = z.strictObject(
  {
    ref: CatalogShareablePluginRefSchema.nullable(),
  },
);
export type CatalogPluginPortableEnableRefResolveResult = z.output<
  typeof CatalogPluginPortableEnableRefResolveResultSchema
>;

// ---- Plugin Catalog List (`plugin-catalog:list`) ----

export const CatalogPluginCatalogListParamsSchema = z.strictObject({
  projectId: IdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogPluginCatalogListParams = z.output<
  typeof CatalogPluginCatalogListParamsSchema
>;

const CatalogPluginCatalogCollectionSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  skillCount: z.number().int().min(0),
  pluginCount: z.number().int().min(0),
  mcpServerCount: z.number().int().min(0),
});

const CatalogPluginCatalogSkillSchema = z.strictObject({
  sourceId: z.string(),
  skillName: z.string(),
  name: z.string(),
  description: z.string(),
  source: z.string(),
  builtIn: z.boolean().optional(),
});

const CatalogPluginCatalogPluginSchema = z
  .object({
    marketplaceId: z.string(),
    pluginName: z.string(),
    name: z.string(),
    description: z.string(),
    marketplaceName: z.string(),
    claudeSupported: z.boolean(),
    codexSupported: z.boolean(),
    harnessCompatibility: z
      .record(z.string(), CanopyJsonValueSchema)
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);

const CatalogPluginCatalogMcpServerSchema = z.strictObject({
  serverId: z.string(),
  configId: z.string(),
  serverName: z.string(),
  configName: z.string(),
  description: z.string(),
  transport: z.enum(['command', 'http']),
});

export const CatalogPluginCatalogListResultSchema = z.strictObject({
  collections: z.array(CatalogPluginCatalogCollectionSchema),
  skills: z.array(CatalogPluginCatalogSkillSchema),
  plugins: z.array(CatalogPluginCatalogPluginSchema),
  mcpServers: z.array(CatalogPluginCatalogMcpServerSchema),
  /**
   * Every device-local MCP server ID listed in `mcp-servers/index.json`,
   * whether or not any config under it is enabled. Desktop callers use this to
   * suppress duplicate hosted account rows when merging curated connectors.
   */
  deviceMcpServerIds: z.array(z.string()).max(1_000),
});
export type CatalogPluginCatalogListResult = z.output<
  typeof CatalogPluginCatalogListResultSchema
>;

// ---- Recommended Plugins Inspect (`recommended-plugins:inspect`) ----

export const CatalogPluginRecommendedInspectParamsSchema = z.strictObject({
  workspaceId: IdSchema,
  worktreeId: IdSchema,
  repoId: IdSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogPluginRecommendedInspectParams = z.output<
  typeof CatalogPluginRecommendedInspectParamsSchema
>;

const CatalogRecommendedPluginInstallSpecSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    repo: z.string(),
    skillName: z.string(),
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    repo: z.string(),
    pluginName: z.string(),
  }),
]);

export const CatalogRecommendedPluginItemSchema = z.strictObject({
  key: z.string(),
  kind: z.enum(['skill', 'plugin', 'claude_plugin', 'codex_plugin']),
  displayName: z.string(),
  displaySource: z.string(),
  ref: CatalogShareablePluginRefSchema,
  installed: z.boolean(),
  selectedByDefault: z.boolean(),
  optedOut: z.boolean(),
  installState: z.enum(['installed', 'installable', 'unavailable']),
  action: z.enum(['none', 'select', 'install-and-select']),
  installSpec: CatalogRecommendedPluginInstallSpecSchema.optional(),
  unavailableReason: z.string().optional(),
});
export type CatalogRecommendedPluginItem = z.output<
  typeof CatalogRecommendedPluginItemSchema
>;

export const CatalogPluginRecommendedInspectResultSchema = z.strictObject({
  workspaceId: IdSchema,
  worktreeId: IdSchema.optional(),
  repoId: IdSchema.optional(),
  scopeLabel: z.string(),
  /**
   * Portable configuration filename (e.g. `canopy.json` or
   * `unstoppable-code.json`) without any host-local directory path. Trusted
   * host adapters project the local path when needed.
   */
  sourceFileName: z.string().min(1).max(256).optional(),
  items: z.array(CatalogRecommendedPluginItemSchema),
  promptItems: z.array(CatalogRecommendedPluginItemSchema),
  requirements: z.array(z.object({}).catchall(CanopyJsonValueSchema)),
  /**
   * True when the repository's `canopy.json` declares environment dependencies
   * that require host-side readiness probing (e.g., connectors, models, MCP).
   */
  hasEnvironmentDependencies: z.boolean().optional(),
});
export type CatalogPluginRecommendedInspectResult = z.output<
  typeof CatalogPluginRecommendedInspectResultSchema
>;

// ---- Operation Progress Stream (`plugins:operation-progress`) ----

export const CatalogMarketplaceOperationProgressSchema = z.strictObject({
  operation: CatalogPluginOperationKindSchema,
  status: CatalogPluginOperationStatusSchema,
  message: z.string().max(4096),
  currentStep: z.number().int().min(0).optional(),
  totalSteps: z.number().int().min(0).optional(),
  marketplaceId: z.string().max(512).optional(),
  repo: z.string().max(512).optional(),
});
export type CatalogMarketplaceOperationProgress = z.output<
  typeof CatalogMarketplaceOperationProgressSchema
>;

export const CatalogPluginOperationProgressParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  operation: CatalogPluginOperationKindSchema.optional(),
});
export type CatalogPluginOperationProgressParams = z.output<
  typeof CatalogPluginOperationProgressParamsSchema
>;

export const CatalogPluginOperationProgressOpenResultSchema = z.strictObject({
  subscriptionId: IdSchema,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CatalogPluginOperationProgressItemSchema = z.strictObject({
  progress: CatalogMarketplaceOperationProgressSchema,
});
export type CatalogPluginOperationProgressItem = z.output<
  typeof CatalogPluginOperationProgressItemSchema
>;

// ---- Operation Error Codes & Registries ----

export const CORE_CATALOG_PLUGIN_READ_CODES = {
  load: [
    'core.catalog.pluginCatalogLegacy',
    'core.catalog.pluginReadUnavailable',
  ],
  loadCacheOnly: [
    'core.catalog.pluginCatalogLegacy',
    'core.catalog.pluginReadUnavailable',
  ],
  readComponent: [
    'core.catalog.pluginComponentInvalid',
    'core.catalog.pluginComponentNotFound',
    'core.catalog.pluginReadUnavailable',
  ],
  previewManifest: [
    'core.catalog.pluginPreviewInvalid',
    'core.catalog.pluginReadUnavailable',
  ],
  resolvePortableRefs: [
    'core.catalog.pluginRefInvalid',
    'core.catalog.pluginReadUnavailable',
  ],
  resolvePortableEnableRef: [
    'core.catalog.pluginRefInvalid',
    'core.catalog.pluginReadUnavailable',
  ],
  listCatalog: ['core.catalog.pluginCatalogUnavailable'],
  inspectRecommended: [
    'core.catalog.pluginRecommendedNotFound',
    'core.catalog.pluginReadUnavailable',
  ],
  operationProgress: ['core.catalog.pluginReadUnavailable'],
} as const;

export const CatalogPluginOperationProgressErrorSchema =
  inherentOperationErrorSchema(
    CORE_CATALOG_PLUGIN_READ_CODES.operationProgress,
  );

export const CatalogPluginOperationProgressEndSchema =
  CanopyStreamEndSchema.extend({
    error: CatalogPluginOperationProgressErrorSchema.nullable(),
  });

/**
 * Plugin and marketplace read queries served by the core daemon (CAN-3166 S8).
 * Kept outside the composed registries so only hosts that wire them advertise
 * them.
 */
export const CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.plugin.marketplaces.load': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginMarketplacesLoadParamsSchema,
      result: CatalogPluginMarketplacesLoadResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_PLUGIN_READ_CODES.load),
    }),
    'core.catalog.plugin.marketplaces.loadCacheOnly': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginMarketplacesLoadCacheOnlyParamsSchema,
      result: CatalogPluginMarketplacesLoadCacheOnlyResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.loadCacheOnly,
      ),
    }),
    'core.catalog.plugin.component.read': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginComponentReadParamsSchema,
      result: CatalogPluginComponentReadResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.readComponent,
      ),
    }),
    'core.catalog.plugin.manifest.preview': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginManifestPreviewParamsSchema,
      result: CatalogPluginManifestPreviewResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.previewManifest,
      ),
    }),
    'core.catalog.plugin.portableRefs.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginPortableRefsResolveParamsSchema,
      result: CatalogPluginPortableRefsResolveResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.resolvePortableRefs,
      ),
    }),
    'core.catalog.plugin.portableEnableRef.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginPortableEnableRefResolveParamsSchema,
      result: CatalogPluginPortableEnableRefResolveResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.resolvePortableEnableRef,
      ),
    }),
    'core.catalog.plugin.catalog.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginCatalogListParamsSchema,
      result: CatalogPluginCatalogListResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.listCatalog,
      ),
    }),
    'core.catalog.plugin.recommended.inspect': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginRecommendedInspectParamsSchema,
      result: CatalogPluginRecommendedInspectResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_PLUGIN_READ_CODES.inspectRecommended,
      ),
    }),
  });

/**
 * Marketplace operation-progress stream served by the core daemon (CAN-3166 S8).
 */
export const CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.plugin.operationProgress.events': defineCanopyStream({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogPluginOperationProgressParamsSchema,
      openResult: CatalogPluginOperationProgressOpenResultSchema,
      item: CatalogPluginOperationProgressItemSchema,
      end: CatalogPluginOperationProgressEndSchema,
      error: CatalogPluginOperationProgressErrorSchema,
    }),
  });
