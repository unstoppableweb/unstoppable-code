import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  assertHostBuildStorageStartup,
  assertOwnedStorageDirectory,
  canonicalStoragePath,
} from '@canopy/core-platform/build-storage-startup';
import {
  dataDirectoryOverride,
  isDevelopmentOrTestBuild,
} from '@canopy/core-runtime/node/build-identity';
import {
  assertDaemonSecureStorageReady,
  type BrandBuildIdentity,
} from '@canopy/core-runtime/node/build-storage-startup';
import {
  historicalSecureDataDir,
  pinDataDirectoryOverrides,
  type BrandSecureDirectoryNames,
} from '@canopy/core-runtime/node/secure-data-dir';

export interface DaemonDataFolder {
  readonly dataRoot: string;
  readonly ordinaryHome?: string;
}

export function daemonDataFolder(
  requested: string,
  identity: BrandBuildIdentity,
): DaemonDataFolder {
  pinDataDirectoryOverrides(process.env);
  const dataOverride = dataDirectoryOverride(process.env, 'CANOPY_DATA_DIR');
  const secureOverride = dataDirectoryOverride(
    process.env,
    'CANOPY_SECURE_DATA_DIR',
  );
  if (dataOverride || secureOverride) return { dataRoot: requested };
  const suppliedHome = homedir();
  const home = canonicalStoragePath(suppliedHome);
  const ordinaryRoot = assertOwnedStorageDirectory(
    join(
      home,
      `.${identity.brandId}${identity.build === 'stable' ? '' : `-${identity.build}`}`,
    ),
  );
  if (canonicalStoragePath(requested) !== ordinaryRoot.canonicalPath) {
    if (!isDevelopmentOrTestBuild())
      throw new Error('Data directory overrides require a dev or test build.');
    return { dataRoot: requested };
  }
  const homeRelativeRoot = relative(suppliedHome, requested);
  assertOwnedStorageDirectory(
    homeRelativeRoot !== '..' &&
      !homeRelativeRoot.startsWith(`..${sep}`) &&
      !isAbsolute(homeRelativeRoot)
      ? join(home, homeRelativeRoot)
      : requested,
  );
  return { dataRoot: ordinaryRoot.canonicalPath, ordinaryHome: home };
}

export function assertDaemonDataFolderReady(
  { dataRoot, ordinaryHome: home }: DaemonDataFolder,
  identity: BrandBuildIdentity,
  secureDirectoryNames: BrandSecureDirectoryNames,
): void {
  if (home === undefined) return;
  assertHostBuildStorageStartup({ home, identity });
  assertDaemonSecureStorageReady({
    historicalPresent:
      assertOwnedStorageDirectory(
        historicalSecureDataDir(home, secureDirectoryNames, identity.build),
      ).kind !== 'missing',
    nestedPresent:
      assertOwnedStorageDirectory(join(dataRoot, 'secure-storage')).kind !==
      'missing',
  });
}
