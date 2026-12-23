import { z } from 'zod';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CatalogMarketplaceOperationProgressSchema } from './plugin-reads';
import {
  CatalogPluginCodexCompatPrepareParamsSchema,
  CatalogPluginCodexCompatResultSchema,
  CatalogPluginCodexCompatSetDisabledParamsSchema,
  CatalogPluginHarnessRecordsUpdateParamsSchema,
  CatalogPluginHarnessRecordsUpdateResultSchema,
  CatalogPluginInstallBuiltInParamsSchema,
  CatalogPluginInstallBuiltInResultSchema,
  CatalogPluginInstallExternalParamsSchema,
  CatalogPluginInstallExternalResultSchema,
  CatalogPluginInstallForHarnessesParamsSchema,
  CatalogPluginInstallForHarnessesResultSchema,
  CatalogPluginMarketplaceAddParamsSchema,
  CatalogPluginMarketplaceAddResultSchema,
  CatalogPluginMarketplaceRefreshParamsSchema,
  CatalogPluginMarketplaceRefreshResultSchema,
  CatalogPluginMarketplaceRemoveParamsSchema,
  CatalogPluginMarketplaceRemoveResultSchema,
  CatalogPluginMarketplaceUpdateParamsSchema,
  CatalogPluginMarketplaceUpdateResultSchema,
  CatalogPluginRetryHarnessInstallParamsSchema,
  CatalogPluginRetryHarnessInstallResultSchema,
  CatalogRecommendedPluginsApplyParamsSchema,
  CatalogRecommendedPluginsApplyResultSchema,
} from './plugin-write-schemas';

/**
 * The only grant the 11 plugin and marketplace writes require (CAN-3166 S9).
 * It is kept apart from the shared `core.catalog.write` so that holding that
 * grant never admits these writes, whose remote-install gate trusts the
 * caller's `remote` flag. The daemon grants it only to the launching desktop's
 * proven peer, which derives `remote` from the bridge or the import policy.
 */
export const CORE_CATALOG_PLUGIN_WRITE_GRANTS = {
  local: 'core.catalog.pluginWrite.local',
} as const;

/**
 * The revisions main requires before it sends a plugin write to the daemon
 * (CAN-9911): the four ops that carry `origin` from version 2. An earlier
 * daemon would refuse `origin`, so main keeps those in process there.
 */
export const CORE_CATALOG_PLUGIN_WRITE_REQUIRED_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.plugin.installExternal': 2,
  'core.catalog.plugin.installForHarnesses': 2,
  'core.catalog.plugin.retryHarnessInstall': 2,
  'core.catalog.recommendedPlugins.apply': 2,
};

/**
 * Minor schema revision 2 of the four `core.catalog.pluginMarketplace.*`
 * writes (protocol rule 5, CAN-9911 T07). Version 1 bounds each catalog row
 * field in the reply at the 32 KiB `CanopyJsonValueSchema` admits. A caller
 * that sends `revision: 2` may receive committed rows up to the catalog
 * document bound. A caller that sends no `revision` gets a reply version 1
 * accepts: the whole reply when it fits, else the outcome without `data`.
 * Main sends it only to a daemon that advertises the revision; an earlier
 * daemon rejects the param as unknown.
 */
export const CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION = 2;

/**
 * Minor schema revision 3 of `core.catalog.pluginMarketplace.add` (CAN-9911
 * A2): the add takes `fromShare`, the share ref that names the marketplace,
 * which the daemon checks and records before any fetch. Main sends it only
 * to a daemon that advertises the revision; an earlier one runs in process.
 */
export const CORE_CATALOG_PLUGIN_MARKETPLACE_ADD_SHARE_REVISION = 3;

/** The marketplace writes whose replies carry catalog rows (CAN-9911 T07). */
export const CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_OPERATIONS = [
  'core.catalog.pluginMarketplace.add',
  'core.catalog.pluginMarketplace.remove',
  'core.catalog.pluginMarketplace.update',
  'core.catalog.pluginMarketplace.refresh',
] as const;

/**
 * `params` with `revision: 2` when `operation` is a marketplace write and the
 * daemon advertises that revision (protocol rule 5, CAN-9911 T07); otherwise
 * `params` unchanged, the version-1 request an earlier daemon accepts.
 */
export function withPluginMarketplaceRowRevision<T extends object>(
  operation: string,
  params: T,
  advertisedRevision: number | undefined,
): T {
  return (
    CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_OPERATIONS as readonly string[]
  ).includes(operation) &&
    (advertisedRevision ?? 1) >= CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION
    ? { ...params, revision: CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION }
    : params;
}

/**
 * The schema revisions the plugin write module advertises (CAN-9911): the
 * required ones above, and minor revision 2 of the marketplace writes, which
 * only a caller that sends `revision: 2` gets (protocol rule 5). Main still
 * sends those to an earlier daemon, without `revision`.
 */
export const CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  ...CORE_CATALOG_PLUGIN_WRITE_REQUIRED_REVISIONS,
  // Revision 2 window and bridge requests remain valid.
  'core.catalog.plugin.installExternal': 3,
  ...Object.fromEntries(
    CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_OPERATIONS.map((operation) => [
      operation,
      CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION,
    ]),
  ),
  'core.catalog.pluginMarketplace.add':
    CORE_CATALOG_PLUGIN_MARKETPLACE_ADD_SHARE_REVISION,
};

export const CORE_CATALOG_PLUGIN_WRITE_CODES = {
  invalidRequest: 'core.catalog.pluginWrite.invalidRequest',
  marketplaceProtected: 'core.catalog.pluginWrite.marketplaceProtected',
  marketplaceNotFound: 'core.catalog.pluginWrite.marketplaceNotFound',
  pluginNotFound: 'core.catalog.pluginWrite.pluginNotFound',
  sourceMismatch: 'core.catalog.pluginWrite.sourceMismatch',
  unsafeSource: 'core.catalog.pluginWrite.unsafeSource',
  uninstallPending: 'core.catalog.pluginWrite.uninstallPending',
  catalogUnhealthy: 'core.catalog.pluginWrite.catalogUnhealthy',
  hostUnattached: 'core.catalog.pluginWrite.hostUnattached',
  /** This host declines this one request before any effect; the session stays attached (CAN-9911 S1). */
  hostDeclined: 'core.catalog.pluginWrite.hostDeclined',
  originRejected: 'core.catalog.pluginWrite.originRejected',
  failed: 'core.catalog.pluginWrite.failed',
} as const;

/**
 * TRANSITIONAL named residuals (CAN-9911 S1, Ruling 20:30 Q1/Q3): why a
 * `hostDeclined` hands one request back to main, in `details.decline`. Each
 * is sent only before any write; main reruns that one request in process.
 */
export const CORE_CATALOG_PLUGIN_WRITE_DECLINES = {
  /** A provider or Git refused credentials; main reruns with its own secrets. */
  credentialsRequired: 'credentialsRequired',
  /** Codex refused a registration as already added; main repairs it. */
  codexAlreadyAdded: 'codexAlreadyAdded',
  /** An official Codex catalog's update; main merges `plugin/installed`. */
  codexOfficialCatalog: 'codexOfficialCatalog',
} as const;

const COMMON_WRITE_CODES = [
  CORE_CATALOG_PLUGIN_WRITE_CODES.invalidRequest,
  CORE_CATALOG_PLUGIN_WRITE_CODES.catalogUnhealthy,
  CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
  CORE_CATALOG_PLUGIN_WRITE_CODES.failed,
] as const;

/** An add or refresh a share may name, or a skill plugin's install, is declined for that request alone. */
const SHARE_DECLINED_CODES = [
  ...COMMON_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
] as const;

/** Remove and update also refuse protected and missing marketplaces. */
const ROW_DECLINED_CODES = [
  ...COMMON_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_CODES.marketplaceProtected,
  CORE_CATALOG_PLUGIN_WRITE_CODES.marketplaceNotFound,
  CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
] as const;

/**
 * The project's own refusals on `recommendedPlugins.apply` keep their code, so
 * main shows a refusal as definite instead of an unknown outcome (CAN-9911).
 */
const RECOMMENDED_APPLY_WORKSPACE_CODES = [
  'core.workspace.notFound',
  'core.workspace.configurationUnavailable',
  'core.workspace.invalidState',
  'core.workspace.revisionConflict',
  'core.workspace.idempotencyKeyReused',
  'core.workspace.requestInProgress',
  'core.workspace.recoveryRequired',
  'core.workspace.outcomeExpired',
] as const;

/**
 * Version 2 of `installExternal`, `installForHarnesses`, `retryHarnessInstall`
 * and `recommendedPlugins.apply` requires `origin`, the originating window or
 * paired device (CAN-9911): their effects depend on who asked, and the
 * session caller is always main's peer.
 *
 * Local desktop plugin and marketplace writes (CAN-3166 S9): registered on the
 * daemon for the launching desktop's proven peer, kept separate from the
 * composed desktop dispatcher registry and from sibling S8 plugin reads.
 */
export const CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.pluginMarketplace.add': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginMarketplaceAddParamsSchema,
      result: CatalogPluginMarketplaceAddResultSchema,
      error: keyedOperationErrorSchema(SHARE_DECLINED_CODES),
    }),
    'core.catalog.pluginMarketplace.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginMarketplaceRemoveParamsSchema,
      result: CatalogPluginMarketplaceRemoveResultSchema,
      error: keyedOperationErrorSchema(ROW_DECLINED_CODES),
    }),
    'core.catalog.pluginMarketplace.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginMarketplaceUpdateParamsSchema,
      result: CatalogPluginMarketplaceUpdateResultSchema,
      error: keyedOperationErrorSchema(ROW_DECLINED_CODES),
    }),
    'core.catalog.pluginMarketplace.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginMarketplaceRefreshParamsSchema,
      result: CatalogPluginMarketplaceRefreshResultSchema,
      error: keyedOperationErrorSchema(SHARE_DECLINED_CODES),
    }),
    'core.catalog.plugin.installExternal': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 3,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginInstallExternalParamsSchema,
      result: CatalogPluginInstallExternalResultSchema,
      // A plugin with skills is declined for that request alone (CAN-9911 I1).
      error: keyedOperationErrorSchema([
        ...SHARE_DECLINED_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.sourceMismatch,
        CORE_CATALOG_PLUGIN_WRITE_CODES.unsafeSource,
        CORE_CATALOG_PLUGIN_WRITE_CODES.uninstallPending,
        CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
      ]),
    }),
    'core.catalog.plugin.installBuiltIn': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginInstallBuiltInParamsSchema,
      result: CatalogPluginInstallBuiltInResultSchema,
      // Codex, curated, skill or unregistered: that request goes to main (CAN-9911 I2).
      error: keyedOperationErrorSchema([
        ...SHARE_DECLINED_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.pluginNotFound,
        CORE_CATALOG_PLUGIN_WRITE_CODES.uninstallPending,
      ]),
    }),
    'core.catalog.plugin.installForHarnesses': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 2,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginInstallForHarnessesParamsSchema,
      result: CatalogPluginInstallForHarnessesResultSchema,
      error: keyedOperationErrorSchema([
        ...COMMON_WRITE_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
      ]),
    }),
    'core.catalog.plugin.retryHarnessInstall': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 2,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginRetryHarnessInstallParamsSchema,
      result: CatalogPluginRetryHarnessInstallResultSchema,
      error: keyedOperationErrorSchema([
        ...COMMON_WRITE_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
      ]),
    }),
    // CAN-9911: the record writes behind One Add for every harness, of which
    // the core daemon is the one writer. Main sends only these; it never
    // writes a record in process.
    'core.catalog.plugin.harnessRecords.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginHarnessRecordsUpdateParamsSchema,
      result: CatalogPluginHarnessRecordsUpdateResultSchema,
      error: keyedOperationErrorSchema(COMMON_WRITE_CODES),
    }),
    'core.catalog.plugin.codexCompat.setDisabled': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginCodexCompatSetDisabledParamsSchema,
      result: CatalogPluginCodexCompatResultSchema,
      error: keyedOperationErrorSchema([
        ...COMMON_WRITE_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.pluginNotFound,
      ]),
    }),
    'core.catalog.plugin.codexCompat.prepare': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginCodexCompatPrepareParamsSchema,
      result: CatalogPluginCodexCompatResultSchema,
      // A build the daemon leaves to main is declined for that request alone.
      error: keyedOperationErrorSchema([
        ...COMMON_WRITE_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.pluginNotFound,
        CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
      ]),
    }),
    'core.catalog.recommendedPlugins.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 2,
      placement: 'core-only',
      idempotency: 'keyed',
      // An apply aborted after it was sent may still commit on the daemon.
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogRecommendedPluginsApplyParamsSchema,
      result: CatalogRecommendedPluginsApplyResultSchema,
      error: keyedOperationErrorSchema([
        ...COMMON_WRITE_CODES,
        CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
        ...RECOMMENDED_APPLY_WORKSPACE_CODES,
      ]),
    }),
  });

export const CORE_CATALOG_PLUGIN_WRITE_OPERATIONS: readonly (keyof typeof CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS)[] =
  [
    'core.catalog.pluginMarketplace.add',
    'core.catalog.pluginMarketplace.remove',
    'core.catalog.pluginMarketplace.update',
    'core.catalog.pluginMarketplace.refresh',
    'core.catalog.plugin.installExternal',
    'core.catalog.plugin.installBuiltIn',
    'core.catalog.plugin.installForHarnesses',
    'core.catalog.plugin.retryHarnessInstall',
    'core.catalog.plugin.harnessRecords.update',
    'core.catalog.plugin.codexCompat.setDisabled',
    'core.catalog.plugin.codexCompat.prepare',
    'core.catalog.recommendedPlugins.apply',
  ];

// ---- Marketplace add/refresh progress (CAN-9911 T06) ----

/** Most frames one operation keeps for a late subscriber. */
export const CATALOG_PLUGIN_MARKETPLACE_PROGRESS_FRAME_LIMIT = 32;
/** Most operations whose frames are kept at once; the oldest is dropped. */
export const CATALOG_PLUGIN_MARKETPLACE_PROGRESS_OPERATION_LIMIT = 64;

export const CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_CODES = {
  operationUnknown: 'core.catalog.pluginMarketplace.progressUnknown',
} as const;

export const CatalogPluginMarketplaceProgressParamsSchema = z.strictObject({
  /** The idempotency key the add or refresh was (or will be) sent with. */
  operationId: z.string().min(1).max(512),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export type CatalogPluginMarketplaceProgressParams = z.output<
  typeof CatalogPluginMarketplaceProgressParamsSchema
>;

export const CatalogPluginMarketplaceProgressOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CatalogPluginMarketplaceProgressItemSchema = z.strictObject({
  operationId: z.string().min(1).max(512),
  /** 1-based, per operation; a gap means frames were dropped by the bound. */
  sequence: z.number().int().min(1),
  /** Refresh start or end generation, scoped to this daemon epoch. */
  refreshGeneration: z.number().int().min(1).optional(),
  progress: CatalogMarketplaceOperationProgressSchema,
});
export type CatalogPluginMarketplaceProgressItem = z.output<
  typeof CatalogPluginMarketplaceProgressItemSchema
>;

export const CatalogPluginMarketplaceProgressErrorSchema =
  inherentOperationErrorSchema([
    CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_CODES.operationUnknown,
  ]);

export const CatalogPluginMarketplaceProgressEndSchema =
  CanopyStreamEndSchema.extend({
    error: CatalogPluginMarketplaceProgressErrorSchema.nullable(),
  });

/**
 * Step progress of one marketplace add or refresh, keyed by its operation id
 * (CAN-9911 T06). Same grant as the writes: only the launching desktop's
 * proven peer subscribes, and it relays frames to its windows. The stream
 * replays the operation's kept frames, then ends after its terminal frame
 * (`complete` or `error`). Kept outside the composed registries: only a host
 * that attaches marketplace add/refresh advertises it.
 */
export const CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.pluginMarketplace.progress': defineCanopyStream({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      params: CatalogPluginMarketplaceProgressParamsSchema,
      openResult: CatalogPluginMarketplaceProgressOpenResultSchema,
      item: CatalogPluginMarketplaceProgressItemSchema,
      end: CatalogPluginMarketplaceProgressEndSchema,
      error: CatalogPluginMarketplaceProgressErrorSchema,
    }),
  });
