export type BillingPlanKey = 'free' | 'individual' | 'business' | 'enterprise';

export type PaidBillingPlanKey = Exclude<BillingPlanKey, 'free'>;

export const BILLING_PLAN_KEYS: readonly BillingPlanKey[] = [
  'free',
  'individual',
  'business',
  'enterprise',
];

export function isBillingPlanKey(value: unknown): value is BillingPlanKey {
  return (
    typeof value === 'string' && BILLING_PLAN_KEYS.some((key) => key === value)
  );
}

export function isPaidBillingPlanKey(
  value: unknown,
): value is PaidBillingPlanKey {
  return isBillingPlanKey(value) && value !== 'free';
}
