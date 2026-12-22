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
// Compile-time parity with `ITEM_INSTALL_HARNESSES`' harness type: adding a
// harness there fails typecheck here until the wire enum lists it.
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
export type PluginWriteStandInCandidate = z.output<
  typeof PluginWriteStandInCandidateSchema
>;

/**
 * Originating caller of a plugin write (CAN-9911): the desktop window or the
 * paired Remote Control device whose IPC call Electron main forwards. The
 * daemon session is main's proven peer, so without this the host would see
 * only main. Main fills it from the IPC sender itself, never from renderer
 * input; the daemon checks it against the session and the `remote` flag and
 * declines `core.catalog.pluginWrite.originRejected` before any effect when
 * main's peer may not assert it. It names a caller and carries no grants.
 */
export const PluginWriteOriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('window'),
    /** Main's window client instance, `electron-web-contents:<id>`. */
    clientInstanceId: z.string().min(1).max(64),
  }),
  z.strictObject({
    kind: z.literal('remoteDevice'),
    /** The paired controller device behind the Remote Control bridge. */
    deviceId: z.string().min(1).max(256),
    /** The bridge's client instance, `remote-bridge:<id>`. */
    clientInstanceId: z.string().min(1).max(64),
  }),
]);
export type PluginWriteOrigin = z.output<typeof PluginWriteOriginSchema>;

/**
 * The optional `revision` param of the four marketplace writes: minor
 * revision 2, `CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION` in
 * `plugin-write-operations.ts` (CAN-9911 T07). The literal stays here so Electron
 * main can read that constant without bundling these schemas.
 */
const MarketplaceRowRevisionSchema = z.literal(2).optional();

/**
 * One field of a catalog row a write op returns. The T03 store commits rows
 * whose fields reach {@link WORKER_CATALOG_CACHE_LIMITS}, far past the
 * 32 KiB {@link CanopyJsonValueSchema} admits, so a reply bounded any tighter
 * would refuse a row the store already committed (CAN-9911 T07). Host-form
 * paths can be longer than their portable form, so each field gets the whole
 * document's bound, not the store's per-field one.
 */
const CatalogRowValueSchema = canopyJsonValueSchemaWithin(
  WORKER_CATALOG_CACHE_LIMITS.documentBytes,
);

/** A plugin row inside a marketplace row: the store's own nesting. */
const CatalogRowPluginSchema = z.object({}).catchall(CatalogRowValueSchema);

/** Portable record envelope for a marketplace row returned by write ops. */
export const PluginWriteMarketplaceRecordSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    plugins: z.array(CatalogRowPluginSchema).optional(),
  })
  .catchall(CatalogRowValueSchema);

/** Portable record envelope for a plugin row returned by write ops. */
export const PluginWritePluginRecordSchema = z
  .object({
    name: z.string(),
    marketplaceId: z.string(),
  })
  .catchall(CanopyJsonValueSchema);

/** Portable record envelope for a plugins cache snapshot. */
export const PluginWriteCacheRecordSchema = z
  .object({
    version: z.number().int(),
    marketplaces: z.array(PluginWriteMarketplaceRecordSchema),
  })
  .catchall(CatalogRowValueSchema);

/** Portable record envelope for per-harness install states. */
export const PluginWriteHarnessInstallsRecordSchema = z
  .object({
    version: z.number().int(),
    harnesses: z.object({}).catchall(CanopyJsonValueSchema),
  })
  .catchall(CanopyJsonValueSchema);

/** Shared IPCResult-compatible envelope for marketplace/plugin write replies. */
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

// --- 1. core.catalog.pluginMarketplace.add ---------------------------------

export const CatalogPluginMarketplaceAddParamsSchema = z.strictObject({
  repo: z.string().min(1).max(2048),
  /**
   * Revision 3 (CAN-9911 A2): the share ref naming this marketplace. The
   * daemon checks it names `repo` and records it before any fetch.
   */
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

// --- 2. core.catalog.pluginMarketplace.remove ------------------------------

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
      /** The retained row, or null once the row is deleted. */
      marketplace: PluginWriteMarketplaceRecordSchema.nullable().optional(),
      removedProviders: z.array(PluginProviderSchema),
    })
    .catchall(CanopyJsonValueSchema),
);
export type CatalogPluginMarketplaceRemoveResult = z.output<
  typeof CatalogPluginMarketplaceRemoveResultSchema
>;

// --- 3. core.catalog.pluginMarketplace.update ------------------------------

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

// --- 4. core.catalog.pluginMarketplace.refresh -----------------------------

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

/** A marketplace row exactly as version 1 declared it. */
const Revision1MarketplaceRecordSchema = z
  .object({ id: z.string(), name: z.string() })
  .catchall(CanopyJsonValueSchema);

/**
 * The four marketplace replies exactly as version 1 declared them (CAN-9911
 * T07): what a caller that sends no `revision` validates against. The host
 * checks a reply against these before it answers such a caller.
 */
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

// --- 5. core.catalog.plugin.installExternal --------------------------------

export const CatalogPluginInstallExternalParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: NameSchema,
  /**
   * For a local caller, the external source URL to clone. For a remote
   * principal (`remote: true`), either empty (`''`, meaning "the source stored
   * on this computer") or a URL matching the stored source; never cloned
   * directly without passing the stored-source & SSRF gate.
   */
  sourceUrl: z.string().max(4096),
  remote: z.boolean(),
  asCompanion: z.boolean().optional(),
  /** Main imports have no window. Strict imports take the remote source gate. */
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

// --- 6. core.catalog.plugin.installBuiltIn ---------------------------------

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

// --- 7. core.catalog.plugin.installForHarnesses ----------------------------

/**
 * The harnesses a verified native copy serves instead of the item (CAN-9832
 * fix 2), read by Electron main from the companion rule over its served
 * catalog (CAN-9911). The core records each one `skipped` and never stages
 * it. Absent: every harness is staged. Optional within revision 2: only a
 * daemon that hosts these writes reads it, and main never runs them in
 * process, so a daemon without the host refuses either way.
 */
/** When a caller's harness write began, as an ISO timestamp (CAN-9911). */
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
  /**
   * When the caller's Add began, before its own set-up checks (CAN-9911): an
   * uninstall of the item the core saw at or after it wins, and the Add
   * writes nothing. Absent: when the core starts it.
   */
  startedAt: HarnessStartedAtSchema.optional(),
  remote: z.boolean(),
  /** Must agree with `remote`: a `remoteDevice` origin iff `remote: true`. */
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

// --- 8. core.catalog.plugin.retryHarnessInstall ----------------------------

export const CatalogPluginRetryHarnessInstallParamsSchema = z.strictObject({
  item: PluginWriteHarnessItemRefSchema,
  harness: PluginHarnessSchema,
  companionServed: CompanionServedSchema.optional(),
  /** When the caller's Try again began, before its repair: a later uninstall wins. */
  startedAt: HarnessStartedAtSchema.optional(),
  /** Remote callers re-check installs but never trigger fetching a plugin source. */
  remote: z.boolean(),
  /** Must agree with `remote`: a `remoteDevice` origin iff `remote: true`. */
  origin: PluginWriteOriginSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginRetryHarnessInstallParams = z.output<
  typeof CatalogPluginRetryHarnessInstallParamsSchema
>;

export const CatalogPluginRetryHarnessInstallResultSchema = z.strictObject({
  record: PluginWriteHarnessInstallsRecordSchema,
});
export type CatalogPluginRetryHarnessInstallResult = z.output<
  typeof CatalogPluginRetryHarnessInstallResultSchema
>;

// --- 8b. core.catalog.plugin.harnessRecords.update -------------------------

/** At most this many items one resync names (CAN-9911). */
export const PLUGIN_HARNESS_RESYNC_ITEMS_MAX = 512;

const PluginItemRefSchema = z.strictObject({
  kind: z.literal('plugin'),
  marketplaceId: IdSchema,
  pluginName: NameSchema,
});

/** A record key, as `harnessInstallItemKey` spells it. */
const HarnessRecordKeySchema = z.string().min(1).max(1024);

const HarnessRecordCompanionSchema = z.strictObject({
  item: PluginItemRefSchema,
  harnesses: PluginHarnessesSchema.min(1),
});

/**
 * One change to the per-harness install records (CAN-9911): the core daemon
 * is their one writer, so every record write main used to make in process is
 * one of these. `resync` checks each named item against the copy now
 * installed (after an update), `releaseLinks` lets every other item go of a
 * plugin added on its own, `linkCompanions` links the native copies one Add
 * installed, and `forget` ends an uninstall (keeping only the links named in
 * `keep`, or every link).
 */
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
    /** When the Add that installed the copies began: a later uninstall wins. */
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
export type CatalogPluginHarnessRecordsUpdateParams = z.output<
  typeof CatalogPluginHarnessRecordsUpdateParamsSchema
>;

/**
 * `record`: the item's record after `linkCompanions` (`null` when the item
 * has none). `removed`: whether `forget` took the record off the disk.
 * `synced`: how many items `resync` rewrote.
 */
export const CatalogPluginHarnessRecordsUpdateResultSchema = z.strictObject({
  record: PluginWriteHarnessInstallsRecordSchema.nullable().optional(),
  removed: z.boolean().optional(),
  synced: z.number().int().min(0).optional(),
});
export type CatalogPluginHarnessRecordsUpdateResult = z.output<
  typeof CatalogPluginHarnessRecordsUpdateResultSchema
>;

// --- 9. core.catalog.plugin.codexCompat.setDisabled ------------------------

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

// --- 10. core.catalog.plugin.codexCompat.prepare ---------------------------

export const CatalogPluginCodexCompatPrepareParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: NameSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogPluginCodexCompatPrepareParams = z.output<
  typeof CatalogPluginCodexCompatPrepareParamsSchema
>;

// --- 11. core.catalog.recommendedPlugins.apply -----------------------------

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
  /** The window or paired device the selection is applied for. */
  origin: PluginWriteOriginSchema,
  _meta: KeyedMetaSchema,
});
export type CatalogRecommendedPluginsApplyParams = z.output<
  typeof CatalogRecommendedPluginsApplyParamsSchema
>;

export const CatalogRecommendedPluginsApplyItemResultSchema = z
  .object({
    key: z.string(),
    status: z.enum(['installed-and-selected', 'selected', 'skipped', 'error']),
    /** Main refreshes harness copies of this install only. Omitted from IPC. */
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
