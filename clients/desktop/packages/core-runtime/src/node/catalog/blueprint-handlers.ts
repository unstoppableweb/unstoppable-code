import type {
  CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
  CatalogBlueprintListParams,
  CatalogBlueprintListResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';

export interface CoreCatalogBlueprintHost {
  listBlueprints(
    params: Pick<CatalogBlueprintListParams, 'allowStaleCache'>,
  ): Promise<CatalogBlueprintListResult>;
  refreshBlueprints(): Promise<CatalogBlueprintListResult>;
}

export function createCoreCatalogBlueprintHandlers(
  host: CoreCatalogBlueprintHost,
): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.blueprint.list': async (params) => {
        try {
          return await host.listBlueprints({
            ...(params.allowStaleCache !== undefined
              ? { allowStaleCache: params.allowStaleCache }
              : {}),
          });
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.blueprint.unavailable',
            message: 'Blueprint catalog could not be loaded.',
            retry: { kind: 'same_request' },
          });
        }
      },
    },
    instructions: {
      'core.catalog.blueprint.refresh': async () => {
        try {
          return await host.refreshBlueprints();
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.blueprint.unavailable',
            message: 'Blueprint catalog refresh failed.',
            retry: { kind: 'same_request' },
          });
        }
      },
    },
  };
}
