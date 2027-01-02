import { isSea } from 'node:sea';
import { posix, win32, type PlatformPath } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { DAEMON_W5_CONFINEMENT_ADDON_FILE } from './w5-worker-file';

export interface DaemonLocation {
  readonly isSea: boolean;
  readonly execPath: string;
  readonly argv1: string | undefined;
}

export const daemonHostLocation = (): DaemonLocation => ({
  isSea: isSea(),
  execPath: process.execPath,
  argv1: process.argv[1],
});

export function isWindowsLocalDrivePath(
  value: string | undefined,
): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z]:\\/.test(value) &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32)
  );
}

export const companionDirectory = (
  paths: PlatformPath,
  location: DaemonLocation,
): string => {
  if (location.isSea) return paths.dirname(location.execPath);
  if (!location.argv1 || !paths.isAbsolute(location.argv1)) return '';
  return paths.dirname(paths.normalize(location.argv1));
};

export function daemonOwnedChildAddon(
  os: PlatformOperatingSystem | null = hostOperatingSystem(),
  location = daemonHostLocation(),
): string | undefined {
  if (os !== 'win32') return undefined;
  const anchor = location.isSea ? location.execPath : location.argv1;
  if (!isWindowsLocalDrivePath(anchor)) return undefined;
  return win32.join(
    win32.dirname(win32.normalize(anchor)),
    DAEMON_W5_CONFINEMENT_ADDON_FILE,
  );
}

export function daemonFolderCommitAddon(
  os: PlatformOperatingSystem | null = hostOperatingSystem(),
  location = daemonHostLocation(),
): string | undefined {
  if (os === 'win32') return daemonOwnedChildAddon(os, location);
  if (os !== 'darwin' && os !== 'linux') return undefined;
  const directory = companionDirectory(posix, location);
  if (directory === '') return undefined;
  return posix.join(directory, DAEMON_W5_CONFINEMENT_ADDON_FILE);
}
