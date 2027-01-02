import type { LedgerPendingTitleRecord } from '@canopy/core-runtime/node/ledger/store';

export type * from '@canopy/core-runtime/node/ledger/service';

let pendingTitleScheduler:
  | ((record: LedgerPendingTitleRecord) => void)
  | undefined;

export function setLedgerPendingTitleScheduler(
  schedule: ((record: LedgerPendingTitleRecord) => void) | undefined,
): void {
  pendingTitleScheduler = schedule;
}

export function scheduleLedgerPendingTitle(
  record: LedgerPendingTitleRecord,
): void {
  pendingTitleScheduler?.(record);
}
