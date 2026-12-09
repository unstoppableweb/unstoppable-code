import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { linuxUpdateCopy } from '@canopy/desktop-shared/lib/linux-update-copy';
import { getCanopyReleaseFlavor } from '../lib/app-identity';
import { detectLinuxInstallSource } from './linux-manual-update';

const PAMAC_MANAGER_PATH = '/usr/bin/pamac-manager';
const UPDATE_MANAGER_PATH = '/usr/bin/update-manager';
const DESKTOP_SESSION_VARIABLES = [
  'DISPLAY',
  'XAUTHORITY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE',
  'XDG_DATA_DIRS',
  'HOME',
  'USER',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'XMODIFIERS',
  'GTK_IM_MODULE',
];

function desktopSessionEnvironment(): NodeJS.ProcessEnv {
  // Only pass the desktop session variables, not the app's runtime environment.
  const env: NodeJS.ProcessEnv = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' };
  for (const name of DESKTOP_SESSION_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

type SystemUpdater = 'update-manager' | 'pamac-manager';

function systemUpdaterPath(updater: SystemUpdater): string {
  return updater === 'pamac-manager' ? PAMAC_MANAGER_PATH : UPDATE_MANAGER_PATH;
}

export async function availableSystemUpdater(confirmedPacman?: {
  packageName: string;
  ownedPath: string;
}): Promise<SystemUpdater | null> {
  try {
    if (hostPlatformOperatingSystem() !== 'linux') return null;
    const { apt, pacman } = linuxUpdateCopy(BRAND, getCanopyReleaseFlavor());
    if (!apt && !pacman) return null;
    // A confirmed install may still report Pamac during a database gap.
    // The launch path does not pass confirmation: it rechecks eligibility.
    const kind = confirmedPacman
      ? 'pacman'
      : (await detectLinuxInstallSource()).kind;
    const updater =
      kind === 'deb' && apt
        ? 'update-manager'
        : kind === 'pacman' && pacman
          ? 'pamac-manager'
          : null;
    if (updater === null) return null;
    const path = systemUpdaterPath(updater);
    if (!(await stat(path)).isFile()) return null;
    await access(path, constants.X_OK);
    return updater;
  } catch {
    return null;
  }
}

/** "Opened" means the process started, not that its GTK window connected. */
export async function openLinuxSystemUpdater(): Promise<{ opened: boolean }> {
  const updater = await availableSystemUpdater();
  if (updater === null) return { opened: false };
  const args = updater === 'pamac-manager' ? ['--updates'] : [];

  return new Promise((resolve) => {
    try {
      const child = spawn(systemUpdaterPath(updater), args, {
        detached: true,
        stdio: 'ignore',
        env: desktopSessionEnvironment(),
      });
      child.once('error', () => resolve({ opened: false }));
      child.once('spawn', () => {
        child.unref();
        resolve({ opened: true });
      });
    } catch {
      resolve({ opened: false });
    }
  });
}
