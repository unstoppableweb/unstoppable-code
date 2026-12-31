import type { AiCreditTransactionType } from '../../../generated/client';

const LEDGER_REASON_LABELS: Readonly<Record<string, string>> = {
  llm_proxy_usage: 'AI usage',
  digest_generation: 'Work Digest report',
  memory_consolidation: 'Memory consolidation',
  cloud_chat_usage: 'Cloud chat usage',
  speech_synthesis: 'Voice',
  cloud_sandbox_usage: 'Cloud workspace compute',
  credit_top_up: 'Credit purchase',
  trial_grant: 'Trial credits',
  trial_grant_backfill: 'Trial credits',
  daily_free_credit_drip: 'Daily free credits',
  monthly_credit_allotment: 'Monthly plan credits',
  monthly_allotment_expiration: 'Monthly credits expired',
  org_membership_credit_allotment: 'Team plan credits',
  org_membership_allotment_expiration: 'Team plan credits expired',
  purchased_credit_expiration: 'Purchased credits expired',
  monthly_allotment_cancel_expiration:
    'Monthly credits expired (plan canceled)',
  org_membership_allotment_cancel_expiration:
    'Team plan credits expired (plan canceled)',
  refund_clawback: 'Reversed refunded credits',
  dispute_won_regrant: 'Credits restored after dispute',
  external_debit: 'AI usage',
  ecw_balance_import: 'Imported credits',
};

const LEDGER_TRANSACTION_TYPE_LABELS: Readonly<
  Record<AiCreditTransactionType, string>
> = {
  GRANT: 'Credits added',
  DAILY_DRIP: 'Daily free credits',
  PURCHASE: 'Credit purchase',
  AUTO_TOP_UP: 'Automatic credit purchase',
  USAGE: 'AI usage',
  REFUND: 'Credits refunded',
  EXPIRATION: 'Credits expired',
  GRANT_EXPIRATION: 'Credits expired',
  REFUND_CLAWBACK: 'Reversed refunded credits',
};

const LEDGER_TRANSACTION_TYPE_LABEL_LOOKUP: ReadonlyMap<string, string> =
  new Map(Object.entries(LEDGER_TRANSACTION_TYPE_LABELS));

export function safeTransactionTypeLabel(transactionType: string): string {
  return (
    LEDGER_TRANSACTION_TYPE_LABEL_LOOKUP.get(transactionType) ??
    'Credit adjustment'
  );
}

export function adminAdjustmentLabel(direction: string | null): string {
  return direction === 'increase' ? 'Credits added' : 'Credit adjustment';
}

export function isKnownLedgerReason(reason: string): boolean {
  return Object.hasOwn(LEDGER_REASON_LABELS, reason.trim().toLowerCase());
}

export function humanizeLedgerReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed === '') {
    return 'Credit adjustment';
  }
  const key = trimmed.toLowerCase();
  const known = Object.hasOwn(LEDGER_REASON_LABELS, key)
    ? LEDGER_REASON_LABELS[key]
    : undefined;
  if (known !== undefined) {
    return known;
  }
  const spaced = trimmed.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function displayModelVersion(modelVersion: string): string {
  const slashIndex = modelVersion.lastIndexOf('/');
  const tail =
    slashIndex >= 0 ? modelVersion.slice(slashIndex + 1) : modelVersion;
  return tail.trim();
}
