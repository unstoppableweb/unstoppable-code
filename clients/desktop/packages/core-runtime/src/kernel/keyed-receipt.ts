export interface KeyedReceiptKey {
  caller: string;
  operation: string;
  idempotencyKey: string;
}

export const KEYED_RECEIPT_DECISIONS = [
  'none',
  'replay',
  'replay-expired',
  'key-reused',
  'in-progress',
  'recovery-required',
] as const;
export type KeyedReceiptDecision = (typeof KEYED_RECEIPT_DECISIONS)[number];

export const KEYED_RECEIPT_RETRY_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
