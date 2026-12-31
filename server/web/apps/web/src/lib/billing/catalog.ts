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

const HISTORICAL_PLAN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  free: 'Free',
  individual: 'Pro',
  business: 'Business',
  enterprise: 'Enterprise',
  'legacy-starter': 'Starter',
  'legacy-pro': 'Pro',
  'legacy-ultra': 'Ultra',
};

export function planDisplayNameFromKey(key: string): string | null {
  return Object.hasOwn(HISTORICAL_PLAN_DISPLAY_NAMES, key)
    ? (HISTORICAL_PLAN_DISPLAY_NAMES[key] ?? null)
    : null;
}

export const DEFAULT_TRIAL_DAYS: number = 30;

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

export function trialEndFrom(start: Date): Date {
  return new Date(
    start.getTime() + getDefaultTrialDays() * 24 * 60 * 60 * 1000,
  );
}

export const TRIAL_PLAN_KEY: BillingPlanKey = 'business';

export { AI_CREDIT_USD_PER_CREDIT } from '@canopy/protocol/billing';

export const AI_CREDIT_VALIDITY_DAYS: number = 30;

export const AI_CREDIT_TOP_UP_MIN_USD: number = BILLING_TOP_UP_MIN_USD;

export const AI_CREDIT_TOP_UP_MAX_USD: number = BILLING_TOP_UP_MAX_USD;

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

const PLAN_PRODUCT_KEY_PREFIX = 'plan:';

export function planKeyFromProductKey(productKey: string): string {
  return productKey.startsWith(PLAN_PRODUCT_KEY_PREFIX)
    ? productKey.slice(PLAN_PRODUCT_KEY_PREFIX.length)
    : productKey;
}
