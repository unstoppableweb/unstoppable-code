import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { createDataRootInvocableInventoryRuntime } from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import {
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  CatalogInvocableInventoryLoadResultSchema,
  CatalogInvocableInventoryRefreshResultSchema,
  CatalogInvocableInventoryResolveResultSchema,
  type CanopyCallerDescriptor,
  type CatalogInvocableInventoryLoadParams,
  type CatalogInvocableInventoryLoadResult,
  type CatalogInvocableInventoryRefreshParams,
  type CatalogInvocableInventoryRefreshResult,
  type CatalogInvocableInventoryResolveParams,
  type CatalogInvocableInventoryResolveResult,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { getDataDir } from '../../lib/paths';

const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:invocable-inventory',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
};

export function inProcessInvocableInventoryRoute(): {
  readonly DAEMON_INVOCABLE_INVENTORY_PLATFORMS: Readonly<
    Record<'darwin' | 'linux' | 'win32', boolean>
  >;
  readonly selectDaemonInvocableInventory: () => boolean;
  readonly loadInvocableInventoryInDaemon: (
    params: CatalogInvocableInventoryLoadParams,
  ) => Promise<CatalogInvocableInventoryLoadResult>;
  readonly refreshInvocableInventoryInDaemon: (
    params?: CatalogInvocableInventoryRefreshParams,
  ) => Promise<CatalogInvocableInventoryRefreshResult>;
  readonly resolveInvocableSelectionInDaemon: (
    params: CatalogInvocableInventoryResolveParams,
  ) => Promise<CatalogInvocableInventoryResolveResult>;
} {
  const runtimes = new Map<string, CanopyDispatcher>();
  const dispatcher = (): CanopyDispatcher => {
    const dataRoot = getDataDir();
    let entry = runtimes.get(dataRoot);
    if (!entry) {
      entry = createDispatcherForDataRoot(dataRoot);
      runtimes.set(dataRoot, entry);
    }
    return entry;
  };
  return {
    DAEMON_INVOCABLE_INVENTORY_PLATFORMS: {
      darwin: true,
      linux: true,
      win32: true,
    },
    selectDaemonInvocableInventory: () => true,
    loadInvocableInventoryInDaemon: async (params) =>
      CatalogInvocableInventoryLoadResultSchema.parse(
        await dispatcher().query(
          'core.catalog.invocableInventory.load',
          params,
          {
            caller: CALLER,
          },
        ),
      ),
    refreshInvocableInventoryInDaemon: async (params = {}) =>
      CatalogInvocableInventoryRefreshResultSchema.parse(
        await dispatcher().instruction(
          'core.catalog.invocableInventory.refresh',
          params,
          { caller: CALLER },
        ),
      ),
    resolveInvocableSelectionInDaemon: async (params) =>
      CatalogInvocableInventoryResolveResultSchema.parse(
        await dispatcher().query(
          'core.catalog.invocableInventory.resolve',
          params,
          { caller: CALLER },
        ),
      ),
  };
}

function createDispatcherForDataRoot(dataRoot: string): CanopyDispatcher {
  const { module } = createDataRootInvocableInventoryRuntime({
    dataRoot,
    os: hostOperatingSystem() ?? 'linux',
  });
  return createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions,
    handlers: module.handlers,
  });
}
