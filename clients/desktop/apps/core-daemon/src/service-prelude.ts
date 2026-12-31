import './user-default-owner';
import { createPlatformEndpointServices } from '@canopy/core-platform/endpoints';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';
import type { BrandSecureDirectoryNames } from '@canopy/core-runtime/node/secure-data-dir';
import { parseCanopyDaemonArguments } from './arguments';
import { assertDaemonDataFolderReady, daemonDataFolder } from './data-folder';
import { openDaemonExitRecord, type DaemonExitRecord } from './exit-record';
import { dataFolderIsFree, waitForFreeDataFolder } from './held-folder-wait';
import { absorbClosedStderr } from './stderr-closure';
import { listenForStopSignals } from './stop-signals';

declare const __CANOPY_DAEMON_SECURE_DIR_NAMES__: BrandSecureDirectoryNames;
declare const __CANOPY_DAEMON_BUILD_BRAND_ID__: string;

export interface ServiceWait {
  readonly stopping: AbortSignal;
  readonly waitedMs: number;
}

export async function waitAsService(): Promise<ServiceWait | undefined> {
  const { dataRoot, lifetime } = parseCanopyDaemonArguments(
    process.argv.slice(2),
  );
  const os = hostOperatingSystem();
  if (lifetime !== 'service' || os === null) return undefined;
  absorbClosedStderr(process.stderr, os);
  const { signal: stopping } = listenForStopSignals(process);
  const identity = compiledBuildIdentity(__CANOPY_DAEMON_BUILD_BRAND_ID__);
  const folder = daemonDataFolder(dataRoot, identity);
  const endpoints = createPlatformEndpointServices(os);
  const waitedFrom = performance.now();
  if (!(await dataFolderIsFree(endpoints, folder.dataRoot))) {
    assertDaemonDataFolderReady(
      folder,
      identity,
      __CANOPY_DAEMON_SECURE_DIR_NAMES__,
    );
    await waitForFreeDataFolder({
      dataRoot: folder.dataRoot,
      endpoints,
      signal: stopping,
      onWaiting: (details) => {
        process.stderr.write(
          `${JSON.stringify({ level: 'info', message: details.state === 'live' ? 'Another daemon may be using this data folder. The background service starts when it exits.' : 'Cannot tell whether another daemon is using this data folder. The background service keeps checking.', details })}\n`,
        );
      },
    });
  }
  return { stopping, waitedMs: performance.now() - waitedFrom };
}

export async function startService(
  startDaemon: (
    wait: Promise<ServiceWait | undefined>,
    exitRecord: DaemonExitRecord | undefined,
  ) => void,
): Promise<void> {
  const exitRecord = openDaemonExitRecord(process.argv.slice(2), process);
  const wait = waitAsService();
  const [outcome] = await Promise.allSettled([wait]);
  if (outcome.status === 'fulfilled' && outcome.value?.stopping.aborted)
    process.stderr.write(exitRecord?.record(0, false).failure ?? '', () =>
      process.exit(0),
    );
  else startDaemon(wait, exitRecord);
}
