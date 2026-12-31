import type {
  BotApprovalRequest,
  BotApprovalRow,
} from '@canopy/protocol/canopy-core';

type StoredCall = BotApprovalRequest['call'];

const MOST_KEPT = 256;
const HIDDEN_VALUE = /\[secret:[A-Z_][A-Z0-9_]{0,63}\]/;

const realCalls = new Map<string, StoredCall>();

const hidesValue = (shown: StoredCall): boolean =>
  HIDDEN_VALUE.test(JSON.stringify(shown));

export function keepRealCall(
  approvalId: string,
  real: StoredCall,
  shown: StoredCall,
): void {
  if (!hidesValue(shown) || realCalls.has(approvalId)) return;
  const oldest = realCalls.keys().next();
  if (realCalls.size >= MOST_KEPT && !oldest.done)
    realCalls.delete(oldest.value);
  realCalls.set(approvalId, real);
}

export function realCallOf(row: {
  readonly approvalId: string;
  readonly call: StoredCall;
}): StoredCall | undefined {
  return (
    realCalls.get(row.approvalId) ??
    (hidesValue(row.call) ? undefined : row.call)
  );
}

export function forgetRealCall(approvalId: string): void {
  realCalls.delete(approvalId);
}

export function forgetSettledCall(row: {
  readonly approvalId: string;
  readonly state: BotApprovalRow['state'];
}): void {
  if (
    row.state === 'declined' ||
    row.state === 'expired' ||
    row.state === 'stale'
  )
    forgetRealCall(row.approvalId);
}

export function takeRealCall(
  row: Parameters<typeof realCallOf>[0],
): StoredCall | undefined {
  const real = realCallOf(row);
  forgetRealCall(row.approvalId);
  return real;
}
