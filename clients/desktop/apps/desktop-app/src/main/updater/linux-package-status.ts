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

const PACMAN_DIR = '/var/lib/pacman';

type ConfirmedPacman = { packageName: string; ownedPath: string };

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

export async function getLinuxPackageStatus(): Promise<LinuxPackageStatusResult> {
  if (hostPlatformOperatingSystem() !== 'linux' || !app.isPackaged)
    return { state: 'unsupported' };

  const { execPath } = process;
  const localDir = join(PACMAN_DIR, 'local');
  if (confirmedPacman === null) {
    const detected = await probeLinuxInstallSource({
      execPath,
      pacmanLocalDir: localDir,
    });
    if (detected.kind === 'pacman') notePacmanInstallConfirmed(detected);
    if (confirmedPacman === null && detected.kind !== 'unknown')
      return { state: 'unsupported' };
  }

  const lock = await observePacmanLock(PACMAN_DIR);
  const source = confirmedPacman;
  if (source === null) {
    const pending =
      lock.state === 'present' ||
      (await mayStillBePacman(localDir, `${BRAND.cliName}-desktop`, execPath));
    return { state: pending ? 'pending' : 'unsupported' };
  }

  const channel = getCanopyReleaseFlavor();
  const base =
    __CANOPY_UPDATE_BASE_URL__.replace(/\/+$/, '') ||
    (channel !== 'stable' ? 'https://releases.unstoppable.ai' : '');
  const [ownership, keyring, systemUpdater] = await Promise.all([
    observePacmanEntries(localDir, source.packageName, source.ownedPath),
    readPacmanKeyringStatus({
      pacmanDir: PACMAN_DIR,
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
