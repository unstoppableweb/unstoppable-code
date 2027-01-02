import {
  canopyDaemonRefusal,
  canopyDaemonRefusalError,
  isOlderCanopyBuild,
} from '@canopy/core-client/node';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  sendDaemonStopSignal,
  stopsOlderBuildDaemons,
} from './daemon-stop-signal';
import {
  admitElectronDaemonOfAnotherBuild,
  confirmPublishedElectronDaemon,
  waitForElectronDaemonRelease,
  type ElectronW5DaemonProbe,
} from './electron-daemon-access';

export type W5RefusedDaemonOutcome = 'released' | 'admitted' | 'replaced';

const STOPPED_DAEMON_RELEASE_WAIT_MS = 60_000;

type Waited = Extract<ElectronW5DaemonProbe, { kind: 'wait' }>;
type AnotherBuild = NonNullable<Waited['anotherBuild']>;

export async function settleRefusedW5Daemon(
  found: Waited,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<W5RefusedDaemonOutcome> {
  if (timeoutMs > 0) {
    await waitForElectronDaemonRelease(found.descriptor, timeoutMs, signal);
    return 'released';
  }
  if (found.anotherBuild === undefined)
    throw canopyDaemonRefusalError(
      'peer_held',
      'Another core is still running and cannot serve this app.',
    );
  signal.throwIfAborted();
  return anotherBuildAtBound(found, found.anotherBuild, signal);
}

async function anotherBuildAtBound(
  found: Waited,
  anotherBuild: AnotherBuild,
  signal: AbortSignal,
): Promise<W5RefusedDaemonOutcome> {
  const appBuildVersion = getDesktopInstrumentationConfig().appVersion;
  if (found.descriptor.lifetime === 'service')
    return attachAnotherBuild(anotherBuild, 'service_lifetime');
  if (
    !stopsOlderBuildDaemons() ||
    !isOlderCanopyBuild(anotherBuild.buildVersion, appBuildVersion)
  )
    return attachAnotherBuild(anotherBuild, 'not_stoppable');
  const { descriptor } = found;
  const identity = await confirmPublishedElectronDaemon(descriptor, signal);
  if (identity === 'changed') return 'released';
  if (identity === 'unconfirmed')
    return attachAnotherBuild(anotherBuild, 'identity_unconfirmed');
  signal.throwIfAborted();
  const sent = sendDaemonStopSignal(descriptor.pid);
  if (sent === 'refused')
    return attachAnotherBuild(anotherBuild, 'signal_refused');
  const facts = {
    daemonBuildVersion: anotherBuild.buildVersion,
    appBuildVersion,
    pid: descriptor.pid,
  };
  if (sent === 'sent')
    logMainProcessWarn(
      "Stopping an older build's background service that outlived the wait",
      facts,
    );
  try {
    await waitForElectronDaemonRelease(
      descriptor,
      STOPPED_DAEMON_RELEASE_WAIT_MS,
      signal,
    );
  } catch (error) {
    if (!signal.aborted && canopyDaemonRefusal(error) === 'peer_held') {
      logMainProcessWarn(
        "An older build's background service did not stop in time",
        facts,
      );
      throw canopyDaemonRefusalError(
        'peer_held',
        'Another core is still stopping and cannot serve this app.',
      );
    }
    throw error;
  }
  return 'replaced';
}

function attachAnotherBuild(
  anotherBuild: AnotherBuild,
  reason:
    | 'not_stoppable'
    | 'identity_unconfirmed'
    | 'signal_refused'
    | 'service_lifetime',
): 'admitted' {
  admitElectronDaemonOfAnotherBuild(anotherBuild.instance);
  logMainProcessWarn(
    "Another build's background service outlived the wait; using it",
    {
      daemonBuildVersion: anotherBuild.buildVersion,
      appBuildVersion: getDesktopInstrumentationConfig().appVersion,
      ...(reason !== 'not_stoppable' && { reason }),
    },
  );
  return 'admitted';
}
