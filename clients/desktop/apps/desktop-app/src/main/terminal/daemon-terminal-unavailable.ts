import { CanopyOperationError } from '@canopy/core-runtime';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';

export const TERMINAL_DAEMON_UNAVAILABLE_CODE =
  'worker.terminal.daemonUnavailable';

export function daemonTerminalUnavailable(
  reason: BackgroundServiceUnreachableReason | 'latched',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: TERMINAL_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { reason, effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

export function isDaemonTerminalUnavailable(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { code, details } = error.payload;
  return (
    code === TERMINAL_DAEMON_UNAVAILABLE_CODE &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    details.effects === 'none'
  );
}
