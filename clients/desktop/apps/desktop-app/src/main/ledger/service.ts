import type { LedgerPendingTitleRecord } from '@canopy/core-runtime/node/ledger/store';

/*
 * The Ledger service runs on core-daemon (CAN-9905 LG-3a): main keeps its
 * types and the hook its title orchestrator registers. The daemon marks a
 * title pending on its change stream, and main's responder queues it here.
 */
export type * from '@canopy/core-runtime/node/ledger/service';

let pendingTitleScheduler:
  | ((record: LedgerPendingTitleRecord) => void)
  | undefined;

/** Connects the daemon's pending titles to the desktop's durable title queue. */
export function setLedgerPendingTitleScheduler(
  schedule: ((record: LedgerPendingTitleRecord) => void) | undefined,
): void {
  pendingTitleScheduler = schedule;
}

/** A title the daemon marked pending; queued when the scheduler runs. */
export function scheduleLedgerPendingTitle(
  record: LedgerPendingTitleRecord,
): void {
  pendingTitleScheduler?.(record);
}
