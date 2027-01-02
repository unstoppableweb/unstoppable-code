import type {
  CatalogPackageAnalysisAnalyzeReferenceParams,
  CatalogPackageAnalysisAnalyzeReferenceResult,
  CatalogPackageAnalysisAnalyzeSubjectParams,
  CatalogPackageAnalysisAnalyzeSubjectResult,
  CatalogPackageAnalysisBindCloudCopyParams,
  CatalogPackageAnalysisBindCloudCopyResult,
  CatalogPackageAnalysisCancelParams,
  CatalogPackageAnalysisCancelResult,
  CatalogPackageAnalysisCommitParams,
  CatalogPackageAnalysisCommitResult,
  CatalogPackageAnalysisInspectParams,
  CatalogPackageAnalysisInspectResult,
  CatalogPackageAnalysisPrepareCommitParams,
  CatalogPackageAnalysisPrepareCommitResult,
  CatalogPackageAnalysisReadBlobParams,
  CatalogPackageAnalysisReadBlobResult,
  CatalogPackageAnalysisRegisterParams,
  CatalogPackageAnalysisRegisterResult,
} from '@canopy/protocol/canopy-core';
import { CORE_CATALOG_PACKAGE_ANALYSIS_GRANT } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  commitPackageAnalysis,
  type PackageAnalysisCommitCloudPort,
  type PackageAnalysisCommitOptions,
} from './commit';
import type { PackageAnalysisRegistry } from './registry';

export type { PackageAnalysisCommitCloudPort, PackageAnalysisCommitOptions };

export type PackageAnalysisSubjectAnalyzer = (
  params: CatalogPackageAnalysisAnalyzeSubjectParams,
  context: CanopyHandlerContext,
) => Promise<CatalogPackageAnalysisAnalyzeSubjectResult>;

export type PackageAnalysisReferenceAnalyzer = (
  params: CatalogPackageAnalysisAnalyzeReferenceParams,
  context: CanopyHandlerContext,
) => Promise<CatalogPackageAnalysisAnalyzeReferenceResult>;

export interface CoreCatalogPackageAnalysisHandlers {
  readonly queries: {
    readonly 'core.catalog.packageAnalysis.inspect': (
      params: CatalogPackageAnalysisInspectParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisInspectResult>;
    readonly 'core.catalog.packageAnalysis.readBlob': (
      params: CatalogPackageAnalysisReadBlobParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisReadBlobResult>;
  };
  readonly instructions: {
    readonly 'core.catalog.packageAnalysis.register': (
      params: CatalogPackageAnalysisRegisterParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisRegisterResult>;
    readonly 'core.catalog.packageAnalysis.cancel': (
      params: CatalogPackageAnalysisCancelParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisCancelResult>;
    readonly 'core.catalog.packageAnalysis.bindCloudCopy': (
      params: CatalogPackageAnalysisBindCloudCopyParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisBindCloudCopyResult>;
    readonly 'core.catalog.packageAnalysis.prepareCommit': (
      params: CatalogPackageAnalysisPrepareCommitParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisPrepareCommitResult>;
    readonly 'core.catalog.packageAnalysis.commit': (
      params: CatalogPackageAnalysisCommitParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisCommitResult>;
    readonly 'core.catalog.packageAnalysis.analyzeSubject': (
      params: CatalogPackageAnalysisAnalyzeSubjectParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisAnalyzeSubjectResult>;
    readonly 'core.catalog.packageAnalysis.analyzeReference': (
      params: CatalogPackageAnalysisAnalyzeReferenceParams,
      context: CanopyHandlerContext,
    ) => Promise<CatalogPackageAnalysisAnalyzeReferenceResult>;
  };
}

function notServed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Package analysis is not served by this host.',
    retry: { kind: 'never' },
  });
}

function assertAuthorizedCaller(context: CanopyHandlerContext): void {
  if (!context.caller.grants.includes(CORE_CATALOG_PACKAGE_ANALYSIS_GRANT)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Package analysis operations require the launching desktop peer.',
      retry: { kind: 'never' },
    });
  }
}

function runSync<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

export function createCoreCatalogPackageAnalysisHandlers(
  registry: PackageAnalysisRegistry,
  commitOptions: PackageAnalysisCommitOptions = {},
  analyzeSubject?: PackageAnalysisSubjectAnalyzer,
  analyzeReference?: PackageAnalysisReferenceAnalyzer,
): CoreCatalogPackageAnalysisHandlers {
  return {
    queries: {
      'core.catalog.packageAnalysis.inspect': (params, context) =>
        runSync(() => {
          assertAuthorizedCaller(context);
          return registry.inspect(params);
        }),
      'core.catalog.packageAnalysis.readBlob': (params, context) =>
        runSync(() => {
          assertAuthorizedCaller(context);
          const bytes = registry.readBlob(params.analysisId, params.sha256);
          return { dataBase64: Buffer.from(bytes).toString('base64') };
        }),
    },
    instructions: {
      'core.catalog.packageAnalysis.register': (params, context) =>
        runSync(() => {
          assertAuthorizedCaller(context);
          return registry.register(params);
        }),
      'core.catalog.packageAnalysis.cancel': (params, context) =>
        runSync(() => {
          assertAuthorizedCaller(context);
          return { removed: registry.cancel(params.analysisId) };
        }),
      'core.catalog.packageAnalysis.bindCloudCopy': (params, context) =>
        runSync(() => {
          assertAuthorizedCaller(context);
          return { bound: registry.bindCloudCopy(params) };
        }),
      'core.catalog.packageAnalysis.prepareCommit': async (params, context) => {
        assertAuthorizedCaller(context);
        return await registry.prepareCommit(params);
      },
      'core.catalog.packageAnalysis.commit': async (params, context) => {
        assertAuthorizedCaller(context);
        return await commitPackageAnalysis(
          registry,
          params,
          context,
          commitOptions,
        );
      },
      'core.catalog.packageAnalysis.analyzeSubject': async (
        params,
        context,
      ) => {
        assertAuthorizedCaller(context);
        if (!analyzeSubject) throw notServed();
        return await analyzeSubject(params, context);
      },
      'core.catalog.packageAnalysis.analyzeReference': async (
        params,
        context,
      ) => {
        assertAuthorizedCaller(context);
        if (!analyzeReference) throw notServed();
        return await analyzeReference(params, context);
      },
    },
  };
}
