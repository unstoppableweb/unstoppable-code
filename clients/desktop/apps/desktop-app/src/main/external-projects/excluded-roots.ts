import {
  getBrandOwnedDataDirRoots,
  getCanopySecureDataDir,
} from '@canopy/execution-engine/canopy-paths';
import { collectExcludedRoots as collectRoots } from '@canopy/core-runtime/node/external-projects/excluded-roots';
import {
  collectOwnOpenCodeSessionIds as collectOwnSessionIds,
  type OwnOpenCodeSessionOptions,
} from '@canopy/core-runtime/node/external-projects/own-opencode-sessions';
import { getDataDir } from '../lib/paths';

export { safeRealpath } from '@canopy/core-runtime/node/external-projects/excluded-roots';

/**
 * Main's own roots for the discovery scan (CAN-2439); core-daemon answers the
 * presence probe over the same rules with its own roots (CAN-9912).
 */

/**
 * Temporary directories never hold real projects, only tool and test
 * scratch. The UI-automation harness keeps every fixture under the OS temp
 * dir, so the E2E build alone may lift that rule through an explicit env
 * opt-in; production builds erase the branch at compile time.
 */
function temporaryRootsExcluded(): boolean {
  if (
    __CANOPY_E2E__ &&
    process.env.CANOPY_E2E_ALLOW_TEMP_PROJECT_IMPORT === '1'
  ) {
    return false;
  }
  return true;
}

export function collectExcludedRoots(): Promise<string[]> {
  return collectRoots({
    dataRoots: [
      getDataDir(),
      getCanopySecureDataDir(),
      ...getBrandOwnedDataDirRoots(),
    ],
    excludeTemporaryRoots: temporaryRootsExcluded(),
  });
}

/** Canopy's own OpenCode session ids across every data root the brand owns. */
export function collectOwnOpenCodeSessionIds(
  options: Omit<OwnOpenCodeSessionOptions, 'dataDirs'> = {},
): Promise<Set<string>> {
  return collectOwnSessionIds({
    ...options,
    dataDirs: [getDataDir(), ...getBrandOwnedDataDirRoots()],
  });
}
