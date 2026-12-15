// ---------------------------------------------------------------------------
// Human-readable labels for AI-credit ledger `reason` codes (CAN-1040).
//
// The ledger stores machine `reason` codes (e.g. `credit_top_up`,
// `llm_proxy_usage`). The wallet UI renders the DTO `description`, which the
// protocol documents as "human-readable", so the raw codes must be mapped here
// before they reach the display. Admin adjustments carry free-text reasons that
// are already human — the fallback prettifies unknown machine codes without
// mangling those.
// ---------------------------------------------------------------------------

import type { AiCreditTransactionType } from '../../../generated/client';

/** Explicit labels for the machine `reason` codes Canopy writes to the ledger. */
const LEDGER_REASON_LABELS: Readonly<Record<string, string>> = {
  llm_proxy_usage: 'AI usage',
  digest_generation: 'Work Digest report',
  // Cloud memory sync consolidating a scope no device consolidated (CAN-5187).
  memory_consolidation: 'Memory consolidation',
  cloud_chat_usage: 'Cloud chat usage',
  // A phrase spoken in a paid cloud voice (`core.voice.speech.synthesize`).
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
  // Cancellation-time allotment expiry (plan credits never outlive their plan).
  monthly_allotment_cancel_expiration:
    'Monthly credits expired (plan canceled)',
  org_membership_allotment_cancel_expiration:
    'Team plan credits expired (plan canceled)',
  // Written by `refund-service.ts`. Both are labelled rather than left to the
  // sentence-case fallback, which would surface the raw internal vocabulary
  // ("Refund clawback" / "Dispute won regrant") in the wallet transaction list
  // and the external `/ledger` API. "Refund clawback" in particular reads as if
  // money were coming back TO the customer, which is the opposite of what the
  // negative row means. `refund_clawback` deliberately uses the SAME wording as
  // the `REFUND_CLAWBACK` transaction-type label in `invoice-credit-usage.ts`,
  // so one reversal reads identically on the wallet and on the invoice.
  refund_clawback: 'Reversed refunded credits',
  dispute_won_regrant: 'Credits restored after dispute',
  // Two codes that already reach customers but had no curated label, so they
  // rendered through the sentence-case fallback as "External debit" / "Ecw
  // balance import". Curated here so the CAN-2300 audience split (which routes
  // anything NOT in this map to a transaction-type label) does not silently
  // change them into something less specific.
  // `external_debit` is ECW's `POST /debit`; `ecw_balance_import` labels the
  // historical rows of the removed one-time ECW balance import.
  external_debit: 'AI usage',
  ecw_balance_import: 'Imported credits',
};

/**
 * Customer-safe labels keyed on `AiCreditTransactionType`. This is the terminal
 * fallback for the wallet/external `description` when a row's `reason` is NOT a
 * curated code — i.e. free text an admin (or an external caller) typed. The
 * transaction type is a closed enum written by the ledger service itself, so it
 * can never carry operator prose.
 *
 * Distinct from `TRANSACTION_TYPE_LABELS` in `invoice-credit-usage.ts`, which
 * labels *aggregated groups* on an invoice ("Credit purchases", plural). These
 * describe a single ledger row.
 *
 * Typed on the Prisma enum on purpose: a transaction type added to the schema
 * without a label here is a COMPILE error, not a silent degrade to
 * `Credit adjustment` in the customer's wallet.
 */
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
  // Same wording as the `REFUND_CLAWBACK` invoice label and the
  // `refund_clawback` reason label above, so one reversal reads identically
  // wherever it surfaces.
  REFUND_CLAWBACK: 'Reversed refunded credits',
};

/**
 * String-keyed lookup derived from the exhaustive record above. A `Map` is the
 * lookup structure whose own API already takes an arbitrary `string` key, so an
 * unrecognized runtime value can be probed without widening the record's type
 * (and without a cast). The record above stays the single source of truth and
 * keeps its compile-time exhaustiveness over `AiCreditTransactionType`.
 */
const LEDGER_TRANSACTION_TYPE_LABEL_LOOKUP: ReadonlyMap<string, string> =
  new Map(Object.entries(LEDGER_TRANSACTION_TYPE_LABELS));

/**
 * Customer-safe label for a ledger row's transaction type. Takes a `string`
 * (not the Prisma enum) so an unrecognized/future value degrades to the neutral
 * `Credit adjustment` rather than leaking a raw enum name — this is the branch
 * that must never echo caller-supplied text.
 */
export function safeTransactionTypeLabel(transactionType: string): string {
  return (
    LEDGER_TRANSACTION_TYPE_LABEL_LOOKUP.get(transactionType) ??
    'Credit adjustment'
  );
}

/**
 * Customer-safe label for an admin adjustment, chosen from the ledger-recorded
 * `adjustmentDirection` metadata (`ledger-service.ts` `adminAdjust`). The raw
 * admin `reason` is an internal audit record and never reaches the customer.
 */
export function adminAdjustmentLabel(direction: string | null): string {
  return direction === 'increase' ? 'Credits added' : 'Credit adjustment';
}

/**
 * Whether `reason` is one of the curated machine codes above. Lets the history
 * service decide "safe to humanize" vs. "fall back to the transaction type"
 * without duplicating the map. Matching is trim + case-insensitive, exactly as
 * {@link humanizeLedgerReason} looks it up.
 */
export function isKnownLedgerReason(reason: string): boolean {
  return Object.hasOwn(LEDGER_REASON_LABELS, reason.trim().toLowerCase());
}

/**
 * Map a raw ledger `reason` to a human-readable description. Known machine codes
 * use the curated labels above; anything else (including admin free-text
 * reasons) is normalized to sentence case with separators turned into spaces.
 */
export function humanizeLedgerReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed === '') {
    return 'Credit adjustment';
  }
  // `Object.hasOwn` for the same reason `safeTransactionTypeLabel` uses a Map:
  // a bare index on a plain object literal reaches `Object.prototype`, so
  // `humanizeLedgerReason('constructor')` would return the `Object` constructor
  // typed as `string`. Unreachable through the live call sites (both gate on
  // `isKnownLedgerReason` first), but this function is exported.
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

/**
 * Strip the vendor prefix from a gateway model slug for a friendlier display,
 * e.g. `deepseek-ai/DeepSeek-V4-Pro` → `DeepSeek-V4-Pro`. Slugs without a `/`
 * are returned as-is.
 *
 * Takes a NON-NULL string on purpose. Model-less credit charges are the expected
 * future case (compute time, deployments — a `reason` with no model), and those
 * must degrade to a reason-only label rather than being stamped with an invented
 * "Unknown model" placeholder. Call sites guard with
 * `modelVersion ? displayModelVersion(modelVersion) : null`.
 */
export function displayModelVersion(modelVersion: string): string {
  const slashIndex = modelVersion.lastIndexOf('/');
  const tail =
    slashIndex >= 0 ? modelVersion.slice(slashIndex + 1) : modelVersion;
  return tail.trim();
}
