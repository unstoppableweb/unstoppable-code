import { homedir } from 'node:os';
import type { RuntimeModule } from '@canopy/core-runtime';
import { brandOwnedDataRoots } from '@canopy/core-runtime/node/external-projects/excluded-roots';
import { createCoreExternalProviderPresenceModule } from '@canopy/core-runtime/node/external-projects/presence-module';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  id as canopyBrandId,
  storage as canopyBrandStorage,
} from '../../../brands/canopy/brand.json';
import {
  id as unstoppableCodeBrandId,
  storage as unstoppableCodeBrandStorage,
} from '../../../brands/unstoppable-code/brand.json';

declare const __CANOPY_E2E__: boolean | undefined;

const BRANDS = [
  { id: canopyBrandId, storage: canopyBrandStorage },
  { id: unstoppableCodeBrandId, storage: unstoppableCodeBrandStorage },
];

export interface ExternalProjectScanScopeOptions {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
  readonly brandId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

export function externalProjectScanScope(
  options: ExternalProjectScanScopeOptions,
): {
  readonly ownDataRoots: readonly string[];
  readonly ownOpenCodeDataDirs: readonly string[];
  readonly ownOriginators: readonly string[];
  readonly excludeTemporaryRoots: boolean;
} {
  const brand = BRANDS.find((candidate) => candidate.id === options.brandId);
  const brandRoots = brand ? brandOwnedDataRoots(homedir(), brand) : [];
  const allowTemporaryRoots =
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    options.environment.CANOPY_E2E_ALLOW_TEMP_PROJECT_IMPORT === '1';
  return {
    ownDataRoots: [options.dataRoot, options.secureDataRoot, ...brandRoots],
    ownOpenCodeDataDirs: [options.dataRoot, ...brandRoots],
    ownOriginators: [options.brandId, 'canopy'],
    excludeTemporaryRoots: !allowTemporaryRoots,
  };
}

export function createDaemonExternalProviderPresenceModule(
  options: ExternalProjectScanScopeOptions & {
    readonly normalizer: Pick<
      WorkspaceConfigNormalizer,
      'normalizeWorkspaceConfig'
    >;
  },
): RuntimeModule {
  return createCoreExternalProviderPresenceModule({
    ...externalProjectScanScope(options),
    dataRoot: options.dataRoot,
    normalizer: options.normalizer,
    env: options.environment,
  });
}
