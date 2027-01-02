import { workerTerminal } from './worker-terminal';

export const DAEMON_TERMINAL_LIMIT = 48;

let pendingStarts = 0;
let pendingReserved = 0;

export function reserveDaemonTerminalSlot(
  kind: 'reserved' | 'other',
  replaced = 0,
): (() => void) | null {
  if (
    (kind === 'reserved' || pendingReserved > 0) &&
    (workerTerminal.daemonTerminals?.count() ?? 0) - replaced + pendingStarts >=
      DAEMON_TERMINAL_LIMIT
  )
    return null;
  pendingStarts++;
  if (kind === 'reserved') pendingReserved++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pendingStarts--;
    if (kind === 'reserved') pendingReserved--;
  };
}
