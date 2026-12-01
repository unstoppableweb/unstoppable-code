import { toCanopyClientError } from '@canopy/core-client';
import {
  CanopyDaemonDeadline,
  canopyDaemonRefusal,
  type CanopyDaemonProbe,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';

/**
 * Whether a consumer attach takes the Windows attach-only path. Its own
 * module so a golden can force that path while its in-test daemon keeps its
 * real platform.
 */
export function isWindowsDaemonAttach(): boolean {
  return hostPlatformOperatingSystem() === 'win32';
}

/**
 * CAN-8196: one bound over every wait and re-probe. A withdrawing daemon
 * publishes for its W5 worker's exit plus about 1 s of unlink retries; 10 s
 * covers that and leaves about 20 s of a lease reconnect's 30 s delivery for
 * preparing, spawning and connecting. Revisit if the daemon's stop order or
 * the delivery budget changes.
 */
export const WITHDRAWING_DAEMON_BOUND_MS = 10_000;

export interface WithdrawingDaemonWait<T> {
  readonly boundMs: number;
  readonly signal: AbortSignal;
  /** Re-reads the descriptor, never connecting, until `descriptor`'s daemon stops publishing. */
  readonly waitForRelease: (
    descriptor: CanopyRuntimeDescriptor,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<unknown>;
  /** A fresh probe; never claims, spawns or leases. */
  readonly probe: (
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<CanopyDaemonProbe<T>>;
  /** Closes a live probe's value that settled after the bound. */
  readonly dispose: (value: T) => PromiseLike<void> | void;
}

const ignore = (): void => {};

/**
 * Waits for each unreachable daemon's descriptor to stop publishing, then
 * probes again, until a probe finds anything else or the bound passes. At the
 * bound it returns the last `unreachable`, which the caller refuses as
 * before. Never spawns: the caller acts on the fresh probe alone.
 */
export async function probeOutWithdrawingDaemon<T>(
  withdrawing: CanopyRuntimeDescriptor,
  options: WithdrawingDaemonWait<T>,
): Promise<CanopyDaemonProbe<T>> {
  const deadline = new CanopyDaemonDeadline(options.boundMs, options.signal);
  let descriptor = withdrawing;
  const atBound = (): CanopyDaemonProbe<T> => ({
    kind: 'unreachable',
    descriptor,
  });
  try {
    for (;;) {
      const published = descriptor;
      try {
        await deadline.run(
          (signal) =>
            options.waitForRelease(published, deadline.remainingMs(), signal),
          toCanopyClientError,
        );
      } catch (error) {
        // The release wait's own bound refuses `peer_held`: this bound passed.
        if (!deadline.failure && canopyDaemonRefusal(error) === 'peer_held')
          return atBound();
        throw error;
      }
      const found = await deadline.run(
        (signal) => options.probe(deadline.remainingMs(), signal),
        toCanopyClientError,
        (late) =>
          void late
            .then((probe) =>
              probe.kind === 'live' ? options.dispose(probe.value) : undefined,
            )
            .then(ignore, ignore),
      );
      if (found.kind !== 'unreachable') return found;
      descriptor = found.descriptor;
    }
  } catch (error) {
    const failure = deadline.failure ?? toCanopyClientError(error);
    if (failure.payload.kind === 'deadline_exceeded') return atBound();
    throw error;
  } finally {
    deadline.dispose();
  }
}
