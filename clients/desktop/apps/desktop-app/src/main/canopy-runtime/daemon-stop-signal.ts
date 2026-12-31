import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { app } from 'electron';

export function stopsOlderBuildDaemons(): boolean {
  if (!app.isPackaged) return false;
  const os = hostOperatingSystem();
  return os === 'darwin' || os === 'linux';
}

export function stopsOwnDaemonBeforeUpdateInstall(): boolean {
  return stopsOlderBuildDaemons();
}

export type DaemonStopSignal = 'sent' | 'gone' | 'refused';

export function sendDaemonStopSignal(pid: number): DaemonStopSignal {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)
    return 'refused';
  try {
    process.kill(pid, 'SIGTERM');
    return 'sent';
  } catch (error) {
    return typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ESRCH'
      ? 'gone'
      : 'refused';
  }
}
