import {
  BILLING_TOP_UP_MIN_USD,
  BILLING_TOP_UP_MAX_USD,
} from '@canopy/protocol';
import {
  isBillingPlanKey,
  isPaidBillingPlanKey,
  type BillingPlanKey,
  type PaidBillingPlanKey,
} from '@canopy/protocol/billing';
import { AI_CREDIT_TOP_UP_FEE_PERCENT } from './top-up-fee-default';
// ---------------------------------------------------------------------------
// AI-credit constants, plus the plan labels historical rows still print.
//
// Subscription tiers are retired: nothing seeds or sells a plan any more. The
// `billing_plans` table stays, with no writer, and old ledger, charge and
// invoice rows still name the plan they were for, so `planDisplayNameFromKey`
// and `planKeyFromProductKey` stay to label them.
// ---------------------------------------------------------------------------

/**
 * Display names of every plan a historical row can name, native and legacy.
 * Frozen copy of the retired plan catalog's `displayName` column: nothing
 * seeds or renames a plan any more.
 */
const HISTORICAL_PLAN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  free: 'Free',
  individual: 'Pro',
  business: 'Business',
  enterprise: 'Enterprise',
  'legacy-starter': 'Starter',
  'legacy-pro': 'Pro',
  'legacy-ultra': 'Ultra',
};

/**
 * Display name for a plan key on a historical ledger, charge or invoice row,
 * or `null` for a key no plan ever used.
 */
export function planDisplayNameFromKey(key: string): string | null {
  return Object.hasOwn(HISTORICAL_PLAN_DISPLAY_NAMES, key)
    ? (HISTORICAL_PLAN_DISPLAY_NAMES[key] ?? null)
    : null;
}

// Trial day-math, retained only while concurrently removed trial callers still
// import it.

/**
 * Static in-code fallback for the paid-trial length in days, used when
 * `CANOPY_DEFAULT_TRIAL_DAYS` is unset or invalid. Deployed envs inject the
 * effective value via Helm `extraEnv` (non-secret, per-env) so the trial length
 * is visible in config rather than buried here — see
 * `docs/web-secrets-and-config.md`.
 */
export const DEFAULT_TRIAL_DAYS: number = 30;

/**
 * Effective number of days a new paid trial lasts before the first charge.
 * Reads `CANOPY_DEFAULT_TRIAL_DAYS` (non-secret, per-env Helm `extraEnv`) and
 * falls back to `DEFAULT_TRIAL_DAYS` when unset, blank, non-numeric, or
 * non-positive. This is the single accessor for the configured trial length.
 */
export function getDefaultTrialDays(): number {
  const raw = process.env.CANOPY_DEFAULT_TRIAL_DAYS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_TRIAL_DAYS;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_TRIAL_DAYS;
  }
  return parsed;
}

/** Trial end for a trial starting at `start` (single source of trial day-math). */
export function trialEndFrom(start: Date): Date {
  return new Date(
    start.getTime() + getDefaultTrialDays() * 24 * 60 * 60 * 1000,
  );
}

/** Capability grant the retired default trial used. */
export const TRIAL_PLAN_KEY: BillingPlanKey = 'business';

// Shared consumption valuation for web billing and desktop cost views.
export { AI_CREDIT_USD_PER_CREDIT } from '@canopy/protocol/billing';

/** Number of days a granted / purchased AI credit balance remains valid. */
export const AI_CREDIT_VALIDITY_DAYS: number = 30;

/**
 * Minimum accepted top-up amount, in USD. Top-up accepts an arbitrary bounded
 * USD amount (2-decimal); this is the enforced floor.
 *
 * It is also Canopy's floor for any single Stripe charge, well above Stripe's
 * own ~50c minimum: card processing costs a fixed ~30c plus a percentage, so
 * tiny charges hand much of themselves to fees and drive disputes.
 */
export const AI_CREDIT_TOP_UP_MIN_USD: number = BILLING_TOP_UP_MIN_USD;

/** Maximum accepted top-up amount, in USD. Enforced ceiling for a single charge. */
export const AI_CREDIT_TOP_UP_MAX_USD: number = BILLING_TOP_UP_MAX_USD;

/**
 * Effective per-env AI-credit top-up service fee (percent). Reads
 * `CANOPY_AI_CREDIT_TOP_UP_FEE_PERCENT` (non-secret, per-env Helm `extraEnv`)
 * and falls back to `AI_CREDIT_TOP_UP_FEE_PERCENT` when unset, blank,
 * non-numeric, or negative. This is the single accessor for the configured fee.
 */
export function getAiCreditTopUpFeePercent(): number {
  const raw = process.env.CANOPY_AI_CREDIT_TOP_UP_FEE_PERCENT;
  if (raw === undefined || raw.trim() === '') {
    return AI_CREDIT_TOP_UP_FEE_PERCENT;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return AI_CREDIT_TOP_UP_FEE_PERCENT;
  }
  return parsed;
}

export { computeTopUpChargeBreakdown } from '@canopy/protocol/billing';

export type { BillingPlanKey, PaidBillingPlanKey };

export { isBillingPlanKey, isPaidBillingPlanKey };

/** Namespace prefix of a historical `BillingSubscription.productKey`. */
const PLAN_PRODUCT_KEY_PREFIX = 'plan:';

/**
 * Strip the `plan:` namespace prefix from a historical subscription product
 * key (`plan:individual` → `individual`), for labelling old rows. A key without
 * the prefix is returned unchanged.
 */
export function planKeyFromProductKey(productKey: string): string {
  return productKey.startsWith(PLAN_PRODUCT_KEY_PREFIX)
    ? productKey.slice(PLAN_PRODUCT_KEY_PREFIX.length)
    : productKey;
}
