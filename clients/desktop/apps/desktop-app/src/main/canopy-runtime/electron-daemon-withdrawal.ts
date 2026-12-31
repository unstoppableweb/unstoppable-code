import { toCanopyClientError } from '@canopy/core-client';
import {
  CanopyDaemonDeadline,
  canopyDaemonRefusal,
  type CanopyDaemonProbe,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';

export function isWindowsDaemonAttach(): boolean {
  return hostPlatformOperatingSystem() === 'win32';
}

export const WITHDRAWING_DAEMON_BOUND_MS = 10_000;

export interface WithdrawingDaemonWait<T> {
  readonly boundMs: number;
  readonly signal: AbortSignal;
  readonly waitForRelease: (
    descriptor: CanopyRuntimeDescriptor,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly probe: (
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<CanopyDaemonProbe<T>>;
  readonly dispose: (value: T) => PromiseLike<void> | void;
}

const ignore = (): void => {};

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
