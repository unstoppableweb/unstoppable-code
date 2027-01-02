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

export const CORE_CATALOG_PLUGIN_WRITE_GRANTS = {
  local: 'core.catalog.pluginWrite.local',
} as const;

export const CORE_CATALOG_PLUGIN_WRITE_REQUIRED_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.plugin.installExternal': 2,
  'core.catalog.plugin.installForHarnesses': 2,
  'core.catalog.plugin.retryHarnessInstall': 2,
  'core.catalog.recommendedPlugins.apply': 2,
};

export const CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION = 2;

export const CORE_CATALOG_PLUGIN_MARKETPLACE_ADD_SHARE_REVISION = 3;

export const CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_OPERATIONS = [
  'core.catalog.pluginMarketplace.add',
  'core.catalog.pluginMarketplace.remove',
  'core.catalog.pluginMarketplace.update',
  'core.catalog.pluginMarketplace.refresh',
] as const;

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

export const CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  ...CORE_CATALOG_PLUGIN_WRITE_REQUIRED_REVISIONS,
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
  hostDeclined: 'core.catalog.pluginWrite.hostDeclined',
  originRejected: 'core.catalog.pluginWrite.originRejected',
  failed: 'core.catalog.pluginWrite.failed',
} as const;

export const CORE_CATALOG_PLUGIN_WRITE_DECLINES = {
  credentialsRequired: 'credentialsRequired',
  codexAlreadyAdded: 'codexAlreadyAdded',
  codexOfficialCatalog: 'codexOfficialCatalog',
} as const;

const COMMON_WRITE_CODES = [
  CORE_CATALOG_PLUGIN_WRITE_CODES.invalidRequest,
  CORE_CATALOG_PLUGIN_WRITE_CODES.catalogUnhealthy,
  CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
  CORE_CATALOG_PLUGIN_WRITE_CODES.failed,
] as const;

const SHARE_DECLINED_CODES = [
  ...COMMON_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
] as const;

const ROW_DECLINED_CODES = [
  ...COMMON_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_CODES.marketplaceProtected,
  CORE_CATALOG_PLUGIN_WRITE_CODES.marketplaceNotFound,
  CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
] as const;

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

export const CATALOG_PLUGIN_MARKETPLACE_PROGRESS_FRAME_LIMIT = 32;
export const CATALOG_PLUGIN_MARKETPLACE_PROGRESS_OPERATION_LIMIT = 64;

export const CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_CODES = {
  operationUnknown: 'core.catalog.pluginMarketplace.progressUnknown',
} as const;

export const CatalogPluginMarketplaceProgressParamsSchema = z.strictObject({
  operationId: z.string().min(1).max(512),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const CatalogPluginMarketplaceProgressOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CatalogPluginMarketplaceProgressItemSchema = z.strictObject({
  operationId: z.string().min(1).max(512),
  sequence: z.number().int().min(1),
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
