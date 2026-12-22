import {
  createCanopyDispatcher,
  defineRuntimeModule,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { createCoreCatalogPackageAnalysisHandlers } from '@canopy/core-runtime/node/catalog/package-analysis/handlers';
import { createPackageAnalysisRegistry } from '@canopy/core-runtime/node/catalog/package-analysis/registry';
import { createSubjectPackageAnalyzer } from '@canopy/execution-engine/node/pipelines/subject-package-analysis';
import {
  CORE_CATALOG_PACKAGE_ANALYSIS_GRANT,
  CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS,
  CatalogPackageAnalysisAnalyzeSubjectResultSchema,
  CatalogPackageAnalysisBindCloudCopyResultSchema,
  CatalogPackageAnalysisCancelResultSchema,
  CatalogPackageAnalysisCommitResultSchema,
  CatalogPackageAnalysisInspectResultSchema,
  CatalogPackageAnalysisPrepareCommitResultSchema,
  CatalogPackageAnalysisReadBlobResultSchema,
  CatalogPackageAnalysisRegisterResultSchema,
  type CanopyCallerDescriptor,
  type CatalogPackageAnalysisAnalyzeSubjectParams,
  type CatalogPackageAnalysisAnalyzeSubjectResult,
  type CatalogPackageAnalysisBindCloudCopyParams,
  type CatalogPackageAnalysisBindCloudCopyResult,
  type CatalogPackageAnalysisCancelParams,
  type CatalogPackageAnalysisCancelResult,
  type CatalogPackageAnalysisCommitParams,
  type CatalogPackageAnalysisCommitResult,
  type CatalogPackageAnalysisInspectParams,
  type CatalogPackageAnalysisInspectResult,
  type CatalogPackageAnalysisPrepareCommitParams,
  type CatalogPackageAnalysisPrepareCommitResult,
  type CatalogPackageAnalysisReadBlobParams,
  type CatalogPackageAnalysisRegisterParams,
  type CatalogPackageAnalysisRegisterResult,
} from '@canopy/protocol/canopy-core';
import type { PackageAnalysisCommitCloudPort } from '@canopy/core-runtime/node/catalog/package-analysis/handlers';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { mapPackageAnalysisCommitDaemonError } from '../../lib/daemon-package-analysis-error';
import {
  loadInvocableInventoryInDaemon,
  refreshInvocableInventoryInDaemon,
} from '../../lib/daemon-invocable-inventory-route';
import { getDataDir } from '../../lib/paths';

const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:package-analysis',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
};

/**
 * Stands in for `../../lib/daemon-package-analysis-route` in Jest suites that
 * run Electron main without a daemon socket (CAN-9911). Serves
 * `core.catalog.packageAnalysis.*` through a real `CanopyDispatcher` over the
 * exact `createPackageAnalysisRegistry` + handlers composed by `core-daemon`.
 * `analyzeSubject` runs the daemon's subject analyzer on the test's data root
 * over the inventory route the suite provides (usually the in-process one).
 */
export function inProcessPackageAnalysisRoute(): {
  readonly DAEMON_PACKAGE_ANALYSIS_PLATFORMS: Readonly<
    Record<'darwin' | 'linux' | 'win32', boolean>
  >;
  readonly selectDaemonPackageAnalysis: () => boolean;
  readonly registerPackageAnalysisInDaemon: (
    params: CatalogPackageAnalysisRegisterParams,
  ) => Promise<CatalogPackageAnalysisRegisterResult>;
  readonly analyzeSubjectPackageInDaemon: (
    params: CatalogPackageAnalysisAnalyzeSubjectParams,
  ) => Promise<CatalogPackageAnalysisAnalyzeSubjectResult>;
  readonly cancelPackageAnalysisInDaemon: (
    params: CatalogPackageAnalysisCancelParams,
  ) => Promise<CatalogPackageAnalysisCancelResult>;
  readonly bindCloudCopyAnalysisInDaemon: (
    params: CatalogPackageAnalysisBindCloudCopyParams,
  ) => Promise<CatalogPackageAnalysisBindCloudCopyResult>;
  readonly inspectPackageAnalysisInDaemon: (
    params: CatalogPackageAnalysisInspectParams,
  ) => Promise<CatalogPackageAnalysisInspectResult>;
  readonly prepareCommitPackageAnalysisInDaemon: (
    params: CatalogPackageAnalysisPrepareCommitParams,
  ) => Promise<CatalogPackageAnalysisPrepareCommitResult>;
  readonly readPackageAnalysisBlobInDaemon: (
    params: CatalogPackageAnalysisReadBlobParams,
  ) => Promise<Uint8Array>;
  readonly commitPackageAnalysisInDaemon: (
    params: Omit<CatalogPackageAnalysisCommitParams, '_meta'>,
  ) => Promise<CatalogPackageAnalysisCommitResult>;
  readonly mapPackageAnalysisCommitDaemonError: typeof mapPackageAnalysisCommitDaemonError;
} {
  const registry = createPackageAnalysisRegistry();
  const inProcessAuthority: PackageAnalysisCommitCloudPort['authority'] = {
    beginProbe: () => ({ generation: 1, sequence: 1 }),
    isCredentialRefused: () => false,
    isProbeSuperseded: () => false,
    onAccountChanged: () => () => undefined,
    read: () =>
      Promise.resolve({
        kind: 'ok' as const,
        record: {
          entry: { apiKey: 'key-1', account: { id: 'acct-1' } },
          apiKey: 'key-1',
          authMode: 'api_key' as const,
          credentialSource: 'manual' as const,
          serverApiKeyId: null,
          accountId: 'acct-1',
          organizationAccessLossState: null,
          personalOrganizationId: null,
          organizationIds: [],
          enforcedSettings: [],
          modelPolicyEnforcementUnavailable: false,
          modelGatewayEnforcementUnavailable: false,
          orgBillingStates: [],
          createdAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
        credentialGeneration: 1,
        sessionExpired: false,
      }),
    recordCredentialRejected: () =>
      Promise.resolve({ kind: 'recorded' as const }),
  };
  const handlers = createCoreCatalogPackageAnalysisHandlers(
    registry,
    {
      cloud: {
        authority: inProcessAuthority,
        baseUrl: 'https://cloud.example.test',
        wellKnownNamespace: 'canopy',
        knownCapabilities: ['collections-crud-v1'],
        // Forward lazily so test suites spying on globalThis.fetch observe every upload call.
        fetch: (...args) => globalThis.fetch(...args),
      },
      sleep: () => Promise.resolve(),
    },
    createSubjectPackageAnalyzer(
      {
        dataRoot: getDataDir,
        platform: process.platform,
        inventory: {
          load: (params) => loadInvocableInventoryInDaemon(params),
          refresh: (params) => refreshInvocableInventoryInDaemon(params),
        },
      },
      registry,
    ),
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
  const dispatcher: CanopyDispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions,
    handlers: module.handlers,
  });

  return {
    DAEMON_PACKAGE_ANALYSIS_PLATFORMS: {
      darwin: true,
      linux: true,
      win32: true,
    },
    selectDaemonPackageAnalysis: () => true,
    registerPackageAnalysisInDaemon: async (params) =>
      CatalogPackageAnalysisRegisterResultSchema.parse(
        await dispatcher.instruction(
          'core.catalog.packageAnalysis.register',
          params,
          { caller: CALLER },
        ),
      ),
    analyzeSubjectPackageInDaemon: async (params) =>
      CatalogPackageAnalysisAnalyzeSubjectResultSchema.parse(
        await dispatcher.instruction(
          'core.catalog.packageAnalysis.analyzeSubject',
          params,
          { caller: CALLER },
        ),
      ),
    cancelPackageAnalysisInDaemon: async (params) =>
      CatalogPackageAnalysisCancelResultSchema.parse(
        await dispatcher.instruction(
          'core.catalog.packageAnalysis.cancel',
          params,
          { caller: CALLER },
        ),
      ),
    bindCloudCopyAnalysisInDaemon: async (params) =>
      CatalogPackageAnalysisBindCloudCopyResultSchema.parse(
        await dispatcher.instruction(
          'core.catalog.packageAnalysis.bindCloudCopy',
          params,
          { caller: CALLER },
        ),
      ),
    inspectPackageAnalysisInDaemon: async (params) =>
      CatalogPackageAnalysisInspectResultSchema.parse(
        await dispatcher.query('core.catalog.packageAnalysis.inspect', params, {
          caller: CALLER,
        }),
      ),
    prepareCommitPackageAnalysisInDaemon: async (params) =>
      CatalogPackageAnalysisPrepareCommitResultSchema.parse(
        await dispatcher.instruction(
          'core.catalog.packageAnalysis.prepareCommit',
          params,
          { caller: CALLER },
        ),
      ),
    readPackageAnalysisBlobInDaemon: async (params) => {
      const result = CatalogPackageAnalysisReadBlobResultSchema.parse(
        await dispatcher.query(
          'core.catalog.packageAnalysis.readBlob',
          params,
          { caller: CALLER },
        ),
      );
      return new Uint8Array(Buffer.from(result.dataBase64, 'base64'));
    },
    commitPackageAnalysisInDaemon: async (params) => {
      try {
        return CatalogPackageAnalysisCommitResultSchema.parse(
          await dispatcher.instruction(
            'core.catalog.packageAnalysis.commit',
            params,
            {
              caller: CALLER,
              metadata: { expectedCloudAccountId: 'acct-1' },
            },
          ),
        );
      } catch (error) {
        throw mapPackageAnalysisCommitDaemonError(error);
      }
    },
    mapPackageAnalysisCommitDaemonError,
  };
}
