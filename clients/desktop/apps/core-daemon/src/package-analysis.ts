import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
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
import { createSubjectPackageAnalyzer } from '@canopy/execution-engine/node/pipelines/subject-package-analysis';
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
 * - `core.catalog.packageAnalysis.analyzeSubject` (Collection and shared
 *   plugin reference analysis, run here when `subject` is composed)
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
  /** What `analyzeSubject` reads; absent, the operation is declined. */
  readonly subject?: DaemonPackageAnalysisSubjectOptions;
}

export interface DaemonPackageAnalysisSubjectOptions {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  /** The invocable inventory module this daemon serves. */
  readonly inventory: RuntimeModule;
}

function inventoryOperation(
  module: RuntimeModule,
  kind: 'queries' | 'instructions',
  name: string,
): (params: unknown, context: CanopyHandlerContext) => Promise<unknown> {
  return (params, context) => {
    const handler = module.handlers[kind][name];
    if (!handler) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The invocable inventory is unavailable.',
          retry: { kind: 'same_request' },
        }),
      );
    }
    // An inventory refusal reaches the analysis caller as this operation's
    // own declared `unavailable`, never as an undeclared inventory code.
    return Promise.resolve(handler(params, context)).catch(() => {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The invocable inventory is unavailable.',
        // The request may already have saved dismissals: never replayed.
        retry: { kind: 'never' },
      });
    });
  };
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
  const subject = options.subject;
  const handlers = createCoreCatalogPackageAnalysisHandlers(
    registry,
    options.commit,
    subject
      ? createSubjectPackageAnalyzer(
          {
            dataRoot: () => subject.dataRoot,
            platform: subject.platform,
            inventory: {
              load: inventoryOperation(
                subject.inventory,
                'queries',
                'core.catalog.invocableInventory.load',
              ),
              refresh: inventoryOperation(
                subject.inventory,
                'instructions',
                'core.catalog.invocableInventory.refresh',
              ),
            },
          },
          registry,
        )
      : undefined,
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
