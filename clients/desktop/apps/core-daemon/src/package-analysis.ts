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
} from '@canopy/core-runtime/node/catalog/package-analysis/registry';
import {
  SKILL_STORE_UNAVAILABLE_MESSAGE,
  SkillContextReadError,
} from '@canopy/core-runtime/node/catalog/skill-store-reads';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createPackageAnalyzers,
  type ReferencePackageAnalysisPorts,
} from '@canopy/execution-engine/node/pipelines/subject-package-analysis';
import {
  CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { DaemonSkillContext } from './skill-context-access';

export interface DaemonPackageAnalysisModule {
  readonly module: RuntimeModule;
  readonly registry: PackageAnalysisRegistry;
}

export interface DaemonPackageAnalysisModuleOptions {
  readonly commit?: PackageAnalysisCommitOptions;
  readonly subject?: DaemonPackageAnalysisSubjectOptions;
}

export interface DaemonPackageAnalysisSubjectOptions {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly inventory: RuntimeModule;
  readonly reference?: DaemonPackageAnalysisReferenceOptions;
}

export interface DaemonPackageAnalysisReferenceOptions extends Omit<
  ReferencePackageAnalysisPorts,
  'withSkillAccess'
> {
  readonly skillContext: Pick<DaemonSkillContext, 'scoped'>;
}

function referencePorts({
  skillContext,
  ...ports
}: DaemonPackageAnalysisReferenceOptions): ReferencePackageAnalysisPorts {
  return {
    ...ports,
    withSkillAccess: async (expectedContext, signal, read) => {
      try {
        return await skillContext.scoped({ expectedContext }, signal, read);
      } catch (error) {
        if (!(error instanceof SkillContextReadError)) throw error;
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: SKILL_STORE_UNAVAILABLE_MESSAGE,
          details: { reason: error.reason },
          retry: { kind: 'same_request' },
        });
      }
    },
  };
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
    return Promise.resolve(handler(params, context)).catch(() => {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The invocable inventory is unavailable.',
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
  const registry = createPackageAnalysisRegistry();
  const subject = options.subject;
  const analyzers =
    subject &&
    createPackageAnalyzers(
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
        ...(subject.reference && {
          reference: referencePorts(subject.reference),
        }),
      },
      registry,
    );
  const handlers = createCoreCatalogPackageAnalysisHandlers(
    registry,
    options.commit,
    analyzers?.analyzeSubject,
    analyzers?.analyzeReference,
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
