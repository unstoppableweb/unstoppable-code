import type { LedgerSessionEndTransition } from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import { endLedgerSessionOnDaemon } from './daemon-ledger-lifecycle-route';

/*
 * The session-end sweep runs on core-daemon (CAN-9905 LG-3b). Main keeps the
 * sources its services register here (delegate generations, archived chats,
 * the delegate sweep admission), which the daemon reads back over the
 * Ledger host channel; an ended session is sent to the daemon.
 */
export * from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';

/** Awaits only the daemon's durable intent write; `failed` when it is down. */
export function notifyLedgerSessionEnded(
  transition: LedgerSessionEndTransition,
): Promise<'recorded' | 'not_needed' | 'failed'> {
  return endLedgerSessionOnDaemon(transition).catch((): 'failed' => 'failed');
}
