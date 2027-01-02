import { isAnotherCanopyBuild } from '@canopy/core-client/node';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  sendDaemonStopSignal,
  stopsOwnDaemonBeforeUpdateInstall,
} from './daemon-stop-signal';
import {
  confirmPublishedElectronDaemon,
  peekElectronDaemonHost,
  readPublishedElectronDaemon,
  refuseElectronDaemonStarts,
} from './electron-daemon-access';

export type OwnDaemonUpdateStop =
  | 'sent'
  | 'not_installing'
  | 'gone'
  | 'not_stoppable'
  | 'not_published'
  | 'not_owner'
  | 'service_lifetime'
  | 'another_build'
  | 'changed'
  | 'unconfirmed'
  | 'refused'
  | 'failed';

const OWN_DAEMON_STOP_BUDGET_MS = 4_000;

type PublishedDaemon = NonNullable<
  Awaited<ReturnType<typeof readPublishedElectronDaemon>>
>;

let updateInstallQuit = false;
let ownedDaemon: Promise<PublishedDaemon | null> | undefined;
let stopping: Promise<OwnDaemonUpdateStop> | undefined;

async function readOwnedDaemon(): Promise<PublishedDaemon | null> {
  const host = peekElectronDaemonHost();
  if (!host || !stopsOwnDaemonBeforeUpdateInstall()) return null;
  const signal = AbortSignal.timeout(OWN_DAEMON_STOP_BUDGET_MS);
  const descriptor = await readPublishedElectronDaemon(signal);
  return descriptor !== null && (await host.owner.isSpawnedDaemon(signal))
    ? descriptor
    : null;
}

export function noteUpdateInstallQuit(): void {
  updateInstallQuit = true;
  ownedDaemon ??= readOwnedDaemon().catch(() => null);
}

export function stopOwnDaemonBeforeUpdateInstall(): Promise<OwnDaemonUpdateStop> {
  if (!updateInstallQuit) return Promise.resolve('not_installing');
  return (stopping ??= stopPublishedDaemon());
}

export function stopOwnedDaemonIfCleanupDidNot(): Promise<OwnDaemonUpdateStop> {
  if (!updateInstallQuit) return Promise.resolve('not_installing');
  return (stopping ??= stopPublishedDaemon(ownedDaemon));
}

async function stopPublishedDaemon(
  onlyOwned?: Promise<PublishedDaemon | null>,
): Promise<OwnDaemonUpdateStop> {
  refuseElectronDaemonStarts();
  if (!stopsOwnDaemonBeforeUpdateInstall()) return 'not_stoppable';
  const signal = AbortSignal.timeout(OWN_DAEMON_STOP_BUDGET_MS);
  const appBuildVersion = getDesktopInstrumentationConfig().appVersion;
  try {
    const descriptor = await readPublishedElectronDaemon(signal);
    if (descriptor === null) return 'not_published';
    if (descriptor.lifetime === 'service') {
      logMainProcessInfo(
        'Leaving the background service running for the update: a service manager runs it',
        { pid: descriptor.pid },
      );
      return 'service_lifetime';
    }
    if (
      appBuildVersion === undefined ||
      appBuildVersion.trim() === '' ||
      isAnotherCanopyBuild(descriptor.buildVersion, appBuildVersion)
    )
      return 'another_build';
    if (onlyOwned) {
      const owned = await onlyOwned;
      if (
        owned?.pid !== descriptor.pid ||
        owned.startIdentity !== descriptor.startIdentity
      )
        return 'not_owner';
    }
    const identity = await confirmPublishedElectronDaemon(descriptor, signal);
    if (identity !== 'same') {
      if (identity === 'unconfirmed')
        logMainProcessWarn(
          "Could not confirm this build's background service before the update; leaving it running",
        );
      return identity;
    }
    signal.throwIfAborted();
    const sent = sendDaemonStopSignal(descriptor.pid);
    if (sent === 'refused')
      logMainProcessWarn(
        "Could not stop this build's background service before the update",
        { pid: descriptor.pid },
      );
    else if (sent === 'sent')
      logMainProcessInfo(
        "Stopping this build's background service before the update",
        { appBuildVersion, pid: descriptor.pid },
      );
    return sent;
  } catch {
    logMainProcessWarn(
      "Could not check this build's background service before the update",
      { timedOut: signal.aborted },
    );
    return 'failed';
  }
}
