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
  readPublishedElectronDaemon,
} from './electron-daemon-access';

/*
 * CAN-8315 (CAN-8121 Leg B1, q-71 "c, only after an update"): before an
 * in-app update installs, a packaged app on macOS or Linux sends SIGTERM to
 * its own build's published daemon, so the updated app's first launch finds
 * no older build to wait out. SIGTERM runs the daemon's phased stop, so
 * owner-bound pipeline runs pause at `app_shutdown` and resume later. Windows'
 * installer already stops the daemon. Forward-only: it helps updates from a
 * build that carries it.
 */

export type OwnDaemonUpdateStop =
  | 'sent'
  /** An ordinary quit: the daemon idles out on its own. */
  | 'not_installing'
  /** ESRCH: it had already exited. */
  | 'gone'
  /** Windows, or an unpackaged app. */
  | 'not_stoppable'
  | 'not_published'
  /** A service daemon (CAN-10787): its service manager updates it. */
  | 'service_lifetime'
  /** Another build's daemon, or this app's build is unknown. */
  | 'another_build'
  /** It stopped publishing, or another daemon publishes in its place. */
  | 'changed'
  /** A failed read or inspection, or a PID that is gone or reused. */
  | 'unconfirmed'
  /** EPERM or any other signal failure. */
  | 'refused'
  /** A read failed or the step ran out of time; nothing was signalled. */
  | 'failed';

/**
 * Local reads only; under the cleanup stage's 5 s best-effort bound, so a
 * late answer never signals after the stage moved on.
 */
const OWN_DAEMON_STOP_BUDGET_MS = 4_000;

let updateInstallQuit = false;

/** The updater's install hook, before it begins quit cleanup. */
export function noteUpdateInstallQuit(): void {
  updateInstallQuit = true;
}

/**
 * Quit cleanup, after this app's daemon sessions closed, so the stop starts
 * no reconnect or respawn. A no-op unless the install hook began this quit.
 * Never waits for the daemon to exit: the drained process exits on its own
 * deadline, and the updated app waits out a stopping daemon. Never rejects,
 * so the install always goes on.
 */
export async function stopOwnDaemonBeforeUpdateInstall(): Promise<OwnDaemonUpdateStop> {
  if (!updateInstallQuit) return 'not_installing';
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
    // An unknown build is never a match: it may be any build's daemon.
    if (
      appBuildVersion === undefined ||
      appBuildVersion.trim() === '' ||
      isAnotherCanopyBuild(descriptor.buildVersion, appBuildVersion)
    )
      return 'another_build';
    // The PID's start identity guards against PID reuse.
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
