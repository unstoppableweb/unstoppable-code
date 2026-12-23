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

/*
 * TRANSITIONAL (CAN-5543, GB12): what the flip launch does with a live daemon
 * that cannot serve W5: an old one in its idle grace after an update (with no
 * W5 host, or an older W5 build's), an incompatible one, a peer started
 * without the W5 host, or another build's that serves W5 (CAN-8121).
 *
 * Option A: wait only, bounded. Never prompt, and call no operation an older
 * daemon may lack, so a launch from any prior version behaves the same. Every
 * daemon build has the 30 s idle grace (CAN-3767 shipped with CAN-3768), and
 * the probe takes no lease, so it exits unless a peer leases it; then the
 * wait ends `peer_held` (`version_skew` for a skewed W5 daemon).
 *
 * Never kill it, with one exception (CAN-8314, q-71 "c, only after an
 * update"): at the bound, an older release's daemon that serves W5, as after
 * an in-app update, gets SIGTERM from a packaged app on macOS and Linux once
 * its PID's start identity is confirmed, and this app starts its own once it
 * exits. A busy daemon of this build, a newer or unordered build, any daemon
 * on Windows, and any daemon an unpackaged (dev) app finds are never
 * signalled. Change the policy here only.
 */

export type W5RefusedDaemonOutcome =
  /** It stopped publishing: probe again. */
  | 'released'
  /** Admitted at the bound: attach to it. */
  | 'admitted'
  /** Stopped at the bound (CAN-8314) and gone: start this build's daemon. */
  | 'replaced';

/**
 * CAN-8314: a stopped daemon publishes until its phased stop closes the W5
 * host and the control plane and its preference writes settle (up to 10 s
 * more, CAN-8592): typically 5-15 s, up to about 50 s when step processes
 * need their 5 s SIGKILL and the 15 s hard exit runs. 60 s covers that.
 * Revisit if the daemon's stop phases change.
 */
const STOPPED_DAEMON_RELEASE_WAIT_MS = 60_000;

type Waited = Extract<ElectronW5DaemonProbe, { kind: 'wait' }>;
type AnotherBuild = NonNullable<Waited['anotherBuild']>;

/**
 * Waits up to `timeoutMs` for `found` to stop publishing; a daemon that
 * outlives it refuses `peer_held`, and the handoff's one bound decision calls
 * back with no time left. At or past the bound a same-build daemon refuses
 * `peer_held`, and the handoff decides (a W5 one without the preference
 * document is attached, CAN-8141); another build's gets only
 * {@link anotherBuildAtBound}.
 */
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
  // Admission and a stop outlive this handoff, so a cancelled one does neither.
  signal.throwIfAborted();
  return anotherBuildAtBound(found, found.anotherBuild, signal);
}

/**
 * CAN-8314 (q-71): another build that serves W5 and outlived the wait. An
 * older release's, as after an in-app update, is stopped and replaced on
 * macOS and Linux; its pipeline runs pause at `app_shutdown` for the
 * interrupted-sessions notice, and an old CLI command attached to it is cut
 * off. Anything else gets {@link attachAnotherBuild}.
 */
async function anotherBuildAtBound(
  found: Waited,
  anotherBuild: AnotherBuild,
  signal: AbortSignal,
): Promise<W5RefusedDaemonOutcome> {
  const appBuildVersion = getDesktopInstrumentationConfig().appVersion;
  // CAN-10787: a service manager runs it and would only start it again.
  if (found.descriptor.lifetime === 'service')
    return attachAnotherBuild(anotherBuild, 'service_lifetime');
  if (
    !stopsOlderBuildDaemons() ||
    !isOlderCanopyBuild(anotherBuild.buildVersion, appBuildVersion)
  )
    return attachAnotherBuild(anotherBuild, 'not_stoppable');
  const { descriptor } = found;
  // The PID's start identity guards against PID reuse.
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
    // Never attach to a daemon that is stopping: the handoff degrades instead.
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

/**
 * COMPATIBILITY DEBT (CAN-8121 Q1, CAN-8314): another build this app does not
 * stop gets what it got before CAN-8121: this app attaches to it. That is a
 * newer or unordered build (a rollback, an unstamped artifact), any build on
 * Windows, whose installer stops the daemon, any build an unpackaged (dev)
 * app finds, and an older one whose PID's
 * start identity cannot be confirmed or that cannot be signalled. Reconsider
 * once the oldest supported release stops its own daemon at install (CAN-10573).
 */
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
