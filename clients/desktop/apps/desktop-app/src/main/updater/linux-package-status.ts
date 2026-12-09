import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isNativeError } from 'node:util/types';
import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { LinuxPackageStatusResult } from '@canopy/desktop-shared/types';
import { getCanopyReleaseFlavor } from '../lib/app-identity';
import {
  observePacmanEntries,
  probeLinuxInstallSource,
} from './linux-manual-update';
import {
  observePacmanLock,
  readPacmanKeyringStatus,
} from './linux-pacman-keyring';
import { availableSystemUpdater } from './linux-system-updater';

type ConfirmedPacman = { packageName: string; ownedPath: string };

// Presentation only. The watcher and release checks still require their own
// live ownership proof; no transaction or relaunch consults this fact.
let confirmedPacman: ConfirmedPacman | null = null;

export function notePacmanInstallConfirmed(source: ConfirmedPacman): void {
  confirmedPacman ??= {
    packageName: source.packageName,
    ownedPath: source.ownedPath,
  };
}

async function mayStillBePacman(
  localDir: string,
  packageName: string,
  execPath: string,
): Promise<boolean> {
  try {
    const entries = await readdir(localDir, { withFileTypes: true });
    const matching = entries.filter(
      (entry) =>
        entry.isDirectory() && entry.name.startsWith(`${packageName}-`),
    );
    if (matching.length === 0) return false;
    const ownedPath = (await realpath(execPath)).replace(/^\//, '');
    const observed = await observePacmanEntries(
      localDir,
      packageName,
      ownedPath,
    );
    return (
      observed.kind === 'unreadable' ||
      observed.versions.length < matching.length
    );
  } catch (error) {
    return (
      !isNativeError(error) || !('code' in error) || error.code !== 'ENOENT'
    );
  }
}

export async function getLinuxPackageStatus({
  pacmanDir = '/var/lib/pacman',
  keyringsDir,
  dpkgInfoDir,
  execPath = process.execPath,
}: {
  pacmanDir?: string;
  keyringsDir?: string;
  dpkgInfoDir?: string;
  execPath?: string;
} = {}): Promise<LinuxPackageStatusResult> {
  if (hostPlatformOperatingSystem() !== 'linux' || !app.isPackaged)
    return { state: 'unsupported' };

  const localDir = join(pacmanDir, 'local');
  if (confirmedPacman === null) {
    // Keep the canonical owned path that proved this install, including if
    // package replacement makes the executable temporarily unavailable.
    const detected = await probeLinuxInstallSource({
      dpkgInfoDir,
      execPath,
      pacmanLocalDir: localDir,
    });
    if (detected.kind === 'pacman') notePacmanInstallConfirmed(detected);
    // The watcher or a concurrent read may have confirmed us during the probe.
    if (confirmedPacman === null && detected.kind !== 'unknown')
      return { state: 'unsupported' };
  }

  const lock = await observePacmanLock(pacmanDir);
  const source = confirmedPacman;
  if (source === null) {
    const pending =
      lock.state === 'present' ||
      (await mayStillBePacman(localDir, `${BRAND.cliName}-desktop`, execPath));
    return { state: pending ? 'pending' : 'unsupported' };
  }

  const channel = getCanopyReleaseFlavor();
  // Targeted Linux builds can omit the stable feed base. The Arch repos
  // still live on the published release host; this is display copy only.
  const base =
    __CANOPY_UPDATE_BASE_URL__.replace(/\/+$/, '') ||
    (channel !== 'stable' ? 'https://releases.unstoppable.ai' : '');
  const [ownership, keyring, systemUpdater] = await Promise.all([
    observePacmanEntries(localDir, source.packageName, source.ownedPath),
    readPacmanKeyringStatus({
      pacmanDir,
      keyringsDir,
      name: BRAND.cliName,
      firstLock: lock,
    }),
    availableSystemUpdater(source),
  ]);
  return {
    state: 'pacman',
    status: {
      manager: 'pacman',
      channel,
      repositoryLine: `Server = ${base}/arch/${BRAND.id}/${channel}/$arch`,
      ownership:
        ownership.kind === 'observed' && ownership.versions.length === 1
          ? 'observed'
          : 'unobservable',
      keyring,
      lock:
        lock.state === 'present'
          ? { present: true, since: lock.since }
          : { present: false },
      systemUpdater: systemUpdater === 'pamac-manager' ? systemUpdater : null,
    },
  };
}
