import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { app } from 'electron';

/*
 * CAN-8314: the one place Electron main signals a core daemon, for the flip
 * handoff's bound (see `settleRefusedW5Daemon`) and, since CAN-8315, before an
 * update installs (see `own-daemon-update-stop.ts`). Its own module so a
 * golden can script the signal and the platform while its in-test daemons
 * share the test's process.
 */

/**
 * Whether this app may stop an older build's daemon at the bound. Only a
 * packaged app is replaced by an in-app update; an unpackaged one shares its
 * dev data root with other checkouts, whose busy daemons it must not stop.
 * Only on macOS and Linux does SIGTERM run the daemon's phased stop: on
 * Windows `process.kill` is TerminateProcess, and the installer already
 * stops the daemon.
 */
export function stopsOlderBuildDaemons(): boolean {
  if (!app.isPackaged) return false;
  const os = hostOperatingSystem();
  return os === 'darwin' || os === 'linux';
}

/**
 * CAN-8315: whether this app stops its own daemon before an update installs.
 * The same apps and platforms, for the same reasons.
 */
export function stopsOwnDaemonBeforeUpdateInstall(): boolean {
  return stopsOlderBuildDaemons();
}

export type DaemonStopSignal =
  | 'sent'
  /** ESRCH: no process has this PID. */
  | 'gone'
  /** EPERM or any other failure: nothing was signalled. */
  | 'refused';

/** Sends SIGTERM to `pid`, never throwing. The caller checks its start identity first. */
export function sendDaemonStopSignal(pid: number): DaemonStopSignal {
  // 0 and negatives name process groups; 1 is init; never this process.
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
