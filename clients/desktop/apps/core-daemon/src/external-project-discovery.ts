declare const __EXTERNAL_PROJECT_STORE_READ_WORKER__: string | undefined;
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreExternalProjectDiscoveryModule,
  createExternalProjectLedgerReader,
} from '@canopy/core-runtime/node/external-projects/discovery-module';
import type { ExternalProjectLedgerStore } from '@canopy/core-runtime/node/external-projects/ledger-store';
import type { StoreReadWorkerSource } from '@canopy/core-runtime/node/external-projects/store-read-runner';
import {
  createDiscoveryGitReads,
  createTrackedProjectReader,
} from '@canopy/core-runtime/node/external-projects/tracked-projects';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git';
import type { WorkspaceCheckoutReads } from '@canopy/core-runtime/node/workspace/workspace-checkout-reads';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  externalProjectScanScope,
  type ExternalProjectScanScopeOptions,
} from './external-provider-presence';

export function embeddedStoreReadWorker(): StoreReadWorkerSource {
  return {
    kind: 'inline',
    code:
      typeof __EXTERNAL_PROJECT_STORE_READ_WORKER__ === 'string'
        ? __EXTERNAL_PROJECT_STORE_READ_WORKER__
        : "throw new Error('The store read worker is not part of this build.');",
  };
}

export function createDaemonExternalProjectDiscoveryModule(
  options: ExternalProjectScanScopeOptions & {
    readonly productName: string;
    readonly platform: PlatformOperatingSystem;
    readonly git: Pick<GitRepositoryReader, 'read'>;
    readonly gitTimeoutMs: number;
    readonly normalizer: Pick<
      WorkspaceConfigNormalizer,
      'normalizeWorkspaceConfig'
    >;
    readonly checkout: WorkspaceCheckoutReads;
    readonly ledger: Pick<ExternalProjectLedgerStore, 'read'>;
    readonly storeWorker?: StoreReadWorkerSource;
  },
): RuntimeModule {
  const git = createDiscoveryGitReads({
    git: options.git,
    dataRoot: options.dataRoot,
    timeoutMs: options.gitTimeoutMs,
  });
  return createCoreExternalProjectDiscoveryModule({
    ...externalProjectScanScope(options),
    productName: options.productName,
    platform: options.platform,
    env: options.environment,
    git,
    storeWorker: options.storeWorker ?? embeddedStoreReadWorker(),
    trackedProjects: createTrackedProjectReader({
      dataRoot: options.dataRoot,
      platform: options.platform,
      normalizer: options.normalizer,
      checkout: options.checkout,
      git,
    }),
    readLedger: createExternalProjectLedgerReader(options.ledger),
  });
}
