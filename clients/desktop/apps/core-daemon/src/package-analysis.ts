import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreCatalogPackageAnalysisHandlers,
  type PackageAnalysisCommitCloudPort,
  type PackageAnalysisCommitOptions,
} from '@canopy/core-runtime/node/catalog/package-analysis/handlers';
import {
  createPackageAnalysisRegistry,
  type PackageAnalysisRegistry,
  type PackageAnalysisRegistryOptions,
} from '@canopy/core-runtime/node/catalog/package-analysis/registry';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

/*
 * Daemon module for the sole-owner capability & pipeline package analysis
 * registry and package upload commit (CAN-9911):
 * - `core.catalog.packageAnalysis.register`
 * - `core.catalog.packageAnalysis.cancel`
 * - `core.catalog.packageAnalysis.bindCloudCopy`
 * - `core.catalog.packageAnalysis.inspect`
 * - `core.catalog.packageAnalysis.prepareCommit`
 * - `core.catalog.packageAnalysis.readBlob`
 * - `core.catalog.packageAnalysis.commit`
 *
 * Only Electron main's proven non-window desktop peer holds
 * `core.catalog.packageAnalysis.manage`.
 */

export interface DaemonPackageAnalysisModule {
  readonly module: RuntimeModule;
  readonly registry: PackageAnalysisRegistry;
}

export interface DaemonPackageAnalysisModuleOptions extends PackageAnalysisRegistryOptions {
  readonly commit?: PackageAnalysisCommitOptions;
}

export function createDaemonPackageAnalysisCloudPort(
  cloudAccount: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  fetch?: typeof globalThis.fetch,
): PackageAnalysisCommitCloudPort {
  return {
    authority: cloudAccount.authority,
    baseUrl: cloud.baseUrl,
    wellKnownNamespace: cloud.wellKnownNamespace,
    ...(fetch !== undefined ? { fetch } : {}),
  };
}

export function createDaemonPackageAnalysisModule(
  options: DaemonPackageAnalysisModuleOptions = {},
): DaemonPackageAnalysisModule {
  const registry = createPackageAnalysisRegistry(options);
  const handlers = createCoreCatalogPackageAnalysisHandlers(
    registry,
    options.commit,
  );
  const module = defineRuntimeModule({
    name: 'core.catalog.packageAnalysis',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
  return { module, registry };
}
