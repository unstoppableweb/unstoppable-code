import { z } from 'zod';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  CanopyJsonValueSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { WORKER_CATALOG_CACHE_LIMITS } from '../../worker/catalog-cache';
import type { HarnessCompatibilityHarness } from '../../../plugins/harness-compatibility';
import { CATALOG_PROVIDERS } from './sources';

const unique = (values: readonly unknown[]): boolean =>
  new Set(values).size === values.length;

const IdSchema = z.string().min(1).max(512);
const NameSchema = z.string().min(1).max(256);
const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: IdSchema,
});

export const PLUGIN_WRITE_PROVIDERS = CATALOG_PROVIDERS;
const PluginProviderSchema = z.enum(PLUGIN_WRITE_PROVIDERS);
const PluginProvidersSchema = z
  .array(PluginProviderSchema)
  .min(1)
  .max(PLUGIN_WRITE_PROVIDERS.length)
  .refine(unique, 'Duplicate provider')
  .meta({ uniqueItems: true });

export const PLUGIN_WRITE_HARNESSES = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
] as const satisfies readonly HarnessCompatibilityHarness[];
type UnlistedWriteHarness = Exclude<
  HarnessCompatibilityHarness,
  (typeof PLUGIN_WRITE_HARNESSES)[number]
>;
const everyWriteHarnessListed: [UnlistedWriteHarness] extends [never]
  ? true
  : UnlistedWriteHarness = true;
void everyWriteHarnessListed;
const PluginHarnessSchema = z.enum(PLUGIN_WRITE_HARNESSES);
const PluginHarnessesSchema = z
  .array(PluginHarnessSchema)
  .max(PLUGIN_WRITE_HARNESSES.length);

export const PluginWriteHarnessItemRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: IdSchema,
    pluginName: NameSchema,
  }),
  z.strictObject({
    kind: z.literal('skill'),
    sourceId: IdSchema,
    skillName: NameSchema,
  }),
]);
export type PluginWriteHarnessItemRef = z.output<
  typeof PluginWriteHarnessItemRefSchema
>;

export const PluginWriteStandInCandidateSchema = z.strictObject({
  endpoint: z.string().min(1).max(2048),
  name: z.string().min(1).max(80),
  curatedKey: z.string().min(1).max(200).optional(),
});

export const PluginWriteOriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('window'),
    clientInstanceId: z.string().min(1).max(64),
  }),
  z.strictObject({
    kind: z.literal('remoteDevice'),
    deviceId: z.string().min(1).max(256),
    clientInstanceId: z.string().min(1).max(64),
  }),
]);
export type PluginWriteOrigin = z.output<typeof PluginWriteOriginSchema>;

const MarketplaceRowRevisionSchema = z.literal(2).optional();

const CatalogRowValueSchema = canopyJsonValueSchemaWithin(
  WORKER_CATALOG_CACHE_LIMITS.documentBytes,
);

const CatalogRowPluginSchema = z.object({}).catchall(CatalogRowValueSchema);

export const PluginWriteMarketplaceRecordSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    plugins: z.array(CatalogRowPluginSchema).optional(),
  })
  .catchall(CatalogRowValueSchema);

export const PluginWritePluginRecordSchema = z
  .object({
    name: z.string(),
    marketplaceId: z.string(),
  })
  .catchall(CanopyJsonValueSchema);

export const PluginWriteCacheRecordSchema = z
  .object({
    version: z.number().int(),
    marketplaces: z.array(PluginWriteMarketplaceRecordSchema),
  })
  .catchall(CatalogRowValueSchema);

export const PluginWriteHarnessInstallsRecordSchema = z
  .object({
    version: z.number().int(),
    harnesses: z.object({}).catchall(CanopyJsonValueSchema),
  })
  .catchall(CanopyJsonValueSchema);

function writeOutcomeSchema<T extends z.ZodType>(
  dataSchema: T,
): z.ZodObject<
  {
    success: z.ZodBoolean;
    error: z.ZodOptional<z.ZodString>;
    data: z.ZodOptional<T>;
  },
  z.core.$catchall<typeof CanopyJsonValueSchema>
> {
  return z
    .object({
      success: z.boolean(),
      error: z.string().optional(),
      data: dataSchema.optional(),
    })
    .catchall(CanopyJsonValueSchema);
}

export const CatalogPluginMarketplaceAddParamsSchema = z.strictObject({
  repo: z.string().min(1).max(2048),
  fromShare: CanopyJsonValueSchema.optional(),
  revision: MarketplaceRowRevisionSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginMarketplaceAddParams = z.output<
  typeof CatalogPluginMarketplaceAddParamsSchema
>;

export const CatalogPluginMarketplaceAddResultSchema = writeOutcomeSchema(
  z
    .object({
      marketplace: PluginWriteMarketplaceRecordSchema,
      providerOutcomes: z.object({}).catchall(CanopyJsonValueSchema),
    })
    .catchall(CanopyJsonValueSchema),
);
export type CatalogPluginMarketplaceAddResult = z.output<
  typeof CatalogPluginMarketplaceAddResultSchema
>;

export const CatalogPluginMarketplaceRemoveParamsSchema = z.strictObject({
  id: IdSchema,
  providers: PluginProvidersSchema.optional(),
  revision: MarketplaceRowRevisionSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginMarketplaceRemoveParams = z.output<
  typeof CatalogPluginMarketplaceRemoveParamsSchema
>;

export const CatalogPluginMarketplaceRemoveResultSchema = writeOutcomeSchema(
  z
    .object({
      marketplaceId: z.string(),
      marketplace: PluginWriteMarketplaceRecordSchema.nullable().optional(),
      removedProviders: z.array(PluginProviderSchema),
    })
    .catchall(CanopyJsonValueSchema),
);
export type CatalogPluginMarketplaceRemoveResult = z.output<
  typeof CatalogPluginMarketplaceRemoveResultSchema
>;

export const CatalogPluginMarketplaceUpdateParamsSchema = z.strictObject({
  id: IdSchema,
  revision: MarketplaceRowRevisionSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginMarketplaceUpdateParams = z.output<
  typeof CatalogPluginMarketplaceUpdateParamsSchema
>;

export const CatalogPluginMarketplaceUpdateResultSchema = writeOutcomeSchema(
  PluginWriteMarketplaceRecordSchema,
);
export type CatalogPluginMarketplaceUpdateResult = z.output<
  typeof CatalogPluginMarketplaceUpdateResultSchema
>;

export const CatalogPluginMarketplaceRefreshParamsSchema = z.strictObject({
  providerUpdates: z.enum(['always', 'if-stale']).optional(),
  includeCodexOfficialStatus: z.boolean().optional(),
  revision: MarketplaceRowRevisionSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginMarketplaceRefreshParams = z.output<
  typeof CatalogPluginMarketplaceRefreshParamsSchema
>;

export const CatalogPluginMarketplaceRefreshResultSchema = writeOutcomeSchema(
  PluginWriteCacheRecordSchema,
);
export type CatalogPluginMarketplaceRefreshResult = z.output<
  typeof CatalogPluginMarketplaceRefreshResultSchema
>;

const Revision1MarketplaceRecordSchema = z
  .object({ id: z.string(), name: z.string() })
  .catchall(CanopyJsonValueSchema);

export const CATALOG_PLUGIN_MARKETPLACE_REVISION1_RESULT_SCHEMAS = {
  'core.catalog.pluginMarketplace.add': writeOutcomeSchema(
    z
      .object({
        marketplace: Revision1MarketplaceRecordSchema,
        providerOutcomes: z.object({}).catchall(CanopyJsonValueSchema),
      })
      .catchall(CanopyJsonValueSchema),
  ),
  'core.catalog.pluginMarketplace.remove': writeOutcomeSchema(
    z
      .object({
        marketplaceId: z.string(),
        removedProviders: z.array(PluginProviderSchema),
      })
      .catchall(CanopyJsonValueSchema),
  ),
  'core.catalog.pluginMarketplace.update': writeOutcomeSchema(
    Revision1MarketplaceRecordSchema,
  ),
  'core.catalog.pluginMarketplace.refresh': writeOutcomeSchema(
    z
      .object({
        version: z.number().int(),
        marketplaces: z.array(Revision1MarketplaceRecordSchema),
      })
      .catchall(CanopyJsonValueSchema),
  ),
} as const;

export const CatalogPluginInstallExternalParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: NameSchema,
  sourceUrl: z.string().max(4096),
  remote: z.boolean(),
  asCompanion: z.boolean().optional(),
  origin: z.discriminatedUnion('kind', [
    ...PluginWriteOriginSchema.options,
    z.strictObject({ kind: z.literal('main'), strict: z.boolean() }),
  ]),
  _meta: KeyedMetaSchema,
});
export type CatalogPluginInstallExternalParams = z.output<
  typeof CatalogPluginInstallExternalParamsSchema
>;

export const CatalogPluginInstallExternalResultSchema = writeOutcomeSchema(
  PluginWritePluginRecordSchema,
);
export type CatalogPluginInstallExternalResult = z.output<
  typeof CatalogPluginInstallExternalResultSchema
>;

export const CatalogPluginInstallBuiltInParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: NameSchema,
  providers: PluginProvidersSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginInstallBuiltInParams = z.output<
  typeof CatalogPluginInstallBuiltInParamsSchema
>;

export const CatalogPluginInstallBuiltInResultSchema = writeOutcomeSchema(
  z
    .object({
      plugin: PluginWritePluginRecordSchema,
      providerOutcomes: z.object({}).catchall(CanopyJsonValueSchema),
    })
    .catchall(CanopyJsonValueSchema),
);
export type CatalogPluginInstallBuiltInResult = z.output<
  typeof CatalogPluginInstallBuiltInResultSchema
>;

const HarnessStartedAtSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid timestamp.');

const CompanionServedSchema = PluginHarnessesSchema.refine(
  unique,
  'Duplicate harness',
).meta({ uniqueItems: true });

export const CatalogPluginInstallForHarnessesParamsSchema = z.strictObject({
  item: PluginWriteHarnessItemRefSchema,
  harnesses: PluginHarnessesSchema,
  pendingHarnesses: PluginHarnessesSchema.optional(),
  mode: z.enum(['add', 'catch-up']).optional(),
  standIn: PluginWriteStandInCandidateSchema.optional(),
  companionServed: CompanionServedSchema.optional(),
  startedAt: HarnessStartedAtSchema.optional(),
  remote: z.boolean(),
  origin: PluginWriteOriginSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginInstallForHarnessesParams = z.output<
  typeof CatalogPluginInstallForHarnessesParamsSchema
>;

export const CatalogPluginInstallForHarnessesResultSchema = z.strictObject({
  record: PluginWriteHarnessInstallsRecordSchema.nullable(),
});
export type CatalogPluginInstallForHarnessesResult = z.output<
  typeof CatalogPluginInstallForHarnessesResultSchema
>;

export const CatalogPluginRetryHarnessInstallParamsSchema = z.strictObject({
  item: PluginWriteHarnessItemRefSchema,
  harness: PluginHarnessSchema,
  companionServed: CompanionServedSchema.optional(),
  startedAt: HarnessStartedAtSchema.optional(),
  remote: z.boolean(),
  origin: PluginWriteOriginSchema,
  _meta: KeyedMetaSchema,
});

export const CatalogPluginRetryHarnessInstallResultSchema = z.strictObject({
  record: PluginWriteHarnessInstallsRecordSchema,
});
export type CatalogPluginRetryHarnessInstallResult = z.output<
  typeof CatalogPluginRetryHarnessInstallResultSchema
>;

export const PLUGIN_HARNESS_RESYNC_ITEMS_MAX = 512;

const PluginItemRefSchema = z.strictObject({
  kind: z.literal('plugin'),
  marketplaceId: IdSchema,
  pluginName: NameSchema,
});

const HarnessRecordKeySchema = z.string().min(1).max(1024);

const HarnessRecordCompanionSchema = z.strictObject({
  item: PluginItemRefSchema,
  harnesses: PluginHarnessesSchema.min(1),
});

export const PluginHarnessRecordChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('resync'),
    items: z
      .array(
        z.strictObject({
          item: PluginWriteHarnessItemRefSchema,
          companionServed: CompanionServedSchema.optional(),
        }),
      )
      .max(PLUGIN_HARNESS_RESYNC_ITEMS_MAX),
  }),
  z.strictObject({
    kind: z.literal('releaseLinks'),
    item: PluginItemRefSchema,
  }),
  z.strictObject({
    kind: z.literal('linkCompanions'),
    item: PluginItemRefSchema,
    companions: z.array(HarnessRecordCompanionSchema).min(1).max(4),
    startedAt: HarnessStartedAtSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('forget'),
    item: PluginWriteHarnessItemRefSchema,
    keep: z.union([z.literal('all'), z.array(HarnessRecordKeySchema).max(64)]),
  }),
]);
export type PluginHarnessRecordChange = z.output<
  typeof PluginHarnessRecordChangeSchema
>;

export const CatalogPluginHarnessRecordsUpdateParamsSchema = z.strictObject({
  change: PluginHarnessRecordChangeSchema,
  _meta: KeyedMetaSchema,
});

export const CatalogPluginHarnessRecordsUpdateResultSchema = z.strictObject({
  record: PluginWriteHarnessInstallsRecordSchema.nullable().optional(),
  removed: z.boolean().optional(),
  synced: z.number().int().min(0).optional(),
});
export type CatalogPluginHarnessRecordsUpdateResult = z.output<
  typeof CatalogPluginHarnessRecordsUpdateResultSchema
>;

export const CatalogPluginCodexCompatSetDisabledParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: NameSchema,
  disabled: z.boolean(),
  _meta: KeyedMetaSchema,
});
export type CatalogPluginCodexCompatSetDisabledParams = z.output<
  typeof CatalogPluginCodexCompatSetDisabledParamsSchema
>;

export const CatalogPluginCodexCompatResultSchema = writeOutcomeSchema(
  PluginWritePluginRecordSchema,
);
export type CatalogPluginCodexCompatResult = z.output<
  typeof CatalogPluginCodexCompatResultSchema
>;

export const CatalogPluginCodexCompatPrepareParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: NameSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginCodexCompatPrepareParams = z.output<
  typeof CatalogPluginCodexCompatPrepareParamsSchema
>;

const RecommendationKeyListSchema = z
  .array(z.string().min(1).max(512))
  .max(256);

export const CatalogRecommendedPluginsApplyParamsSchema = z.strictObject({
  workspaceId: IdSchema,
  worktreeId: IdSchema,
  repoId: IdSchema.optional(),
  selectedKeys: RecommendationKeyListSchema,
  optOutKeys: RecommendationKeyListSchema.optional(),
  clearOptOutKeys: RecommendationKeyListSchema.optional(),
  origin: PluginWriteOriginSchema,
  _meta: KeyedMetaSchema,
});

export const CatalogRecommendedPluginsApplyItemResultSchema = z
  .object({
    key: z.string(),
    status: z.enum(['installed-and-selected', 'selected', 'skipped', 'error']),
    installedItem: PluginWriteHarnessItemRefSchema.optional(),
    message: z.string().optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogRecommendedPluginsSelectionResultSchema = z
  .object({
    collectionIds: z.array(z.string()),
    skillRefs: z.array(
      z.strictObject({
        owner: SelectionRefOwnerSchema.optional(),
        sourceId: z.string(),
        skillName: z.string(),
      }),
    ),
    pluginRefs: z.array(
      z.strictObject({
        owner: SelectionRefOwnerSchema.optional(),
        marketplaceId: z.string(),
        pluginName: z.string(),
      }),
    ),
    mcpServerRefs: z
      .array(
        z.strictObject({
          owner: SelectionRefOwnerSchema.optional(),
          serverId: z.string(),
          configId: z.string(),
        }),
      )
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogRecommendedPluginsApplyResultSchema = z
  .object({
    workspaceId: z.string(),
    worktreeId: z.string().optional(),
    repoId: z.string().optional(),
    results: z.array(CatalogRecommendedPluginsApplyItemResultSchema),
    defaultPluginSelections: CatalogRecommendedPluginsSelectionResultSchema,
    recommendedPluginOptOutKeys: z.array(z.string()),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedPluginsApplyResult = z.output<
  typeof CatalogRecommendedPluginsApplyResultSchema
>;
