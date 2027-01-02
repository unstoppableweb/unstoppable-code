import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

const LOCAL_RECEIPT_PREFIX = 'local:';
const LOCAL_RECEIPTS_KEPT = 50;

export function localControlReceipt(requestId: string): string {
  return `${LOCAL_RECEIPT_PREFIX}${requestId}`;
}

export function hasControlReceipt(
  state: Pick<ExecutionState, 'portal_command_ids'>,
  receipt: string | undefined,
): boolean {
  return (
    receipt !== undefined &&
    state.portal_command_ids?.includes(receipt) === true
  );
}

export function recordControlReceipt(
  state: Pick<ExecutionState, 'portal_command_ids'>,
  receipt: string | undefined,
): void {
  if (!receipt) return;
  const receipts = [
    ...(state.portal_command_ids ?? []).filter(
      (candidate) => candidate !== receipt,
    ),
    receipt,
  ];
  const dropped = new Set(
    receipts
      .filter((candidate) => candidate.startsWith(LOCAL_RECEIPT_PREFIX))
      .slice(0, -LOCAL_RECEIPTS_KEPT),
  );
  state.portal_command_ids = receipts.filter(
    (candidate) => !dropped.has(candidate),
  );
}
