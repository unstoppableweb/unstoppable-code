import { homedir } from 'node:os';
import type { RuntimeModule } from '@canopy/core-runtime';
import { brandOwnedDataRoots } from '@canopy/core-runtime/node/external-projects/excluded-roots';
import { createCoreExternalProviderPresenceModule } from '@canopy/core-runtime/node/external-projects/presence-module';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
// Named imports so the bundle keeps only the two keys read here.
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

/**
 * CAN-9912 L6: compose `core.workspace.externalProviderPresence.get` with the
 * roots Electron main excluded: this daemon's data root, its secure root and
 * every data root the brand owns, plus the OS temp roots. Provider stores
 * resolve from the launcher-forwarded environment.
 */
export function createDaemonExternalProviderPresenceModule(options: {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
  readonly brandId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
}): RuntimeModule {
  const brand = BRANDS.find((candidate) => candidate.id === options.brandId);
  const brandRoots = brand ? brandOwnedDataRoots(homedir(), brand) : [];
  // Only an E2E build may admit temp-dir fixtures, as in Electron main.
  const allowTemporaryRoots =
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    options.environment.CANOPY_E2E_ALLOW_TEMP_PROJECT_IMPORT === '1';
  return createCoreExternalProviderPresenceModule({
    dataRoot: options.dataRoot,
    ownDataRoots: [options.dataRoot, options.secureDataRoot, ...brandRoots],
    ownOpenCodeDataDirs: [options.dataRoot, ...brandRoots],
    ownOriginators: [options.brandId, 'canopy'],
    excludeTemporaryRoots: !allowTemporaryRoots,
    normalizer: options.normalizer,
    env: options.environment,
  });
}
