import type { LedgerSessionEndTransition } from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import { endLedgerSessionOnDaemon } from './daemon-ledger-lifecycle-route';

export * from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';

export function notifyLedgerSessionEnded(
  transition: LedgerSessionEndTransition,
): Promise<'recorded' | 'not_needed' | 'failed'> {
  return endLedgerSessionOnDaemon(transition).catch((): 'failed' => 'failed');
}
