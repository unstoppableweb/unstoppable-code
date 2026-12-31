import { BILLING_CAPABILITIES, type BillingCapability } from '@canopy/protocol';

export const LEGACY_FREE_ACCESS = true as const;

export const LEGACY_PLAN = null;
export const LEGACY_TRIAL = null;
export const LEGACY_ENTITLEMENT_SOURCE = 'none' as const;

export const LEGACY_LAPSE = null;

export const LEGACY_BILLING_ACTIVE = true as const;

export const LEGACY_TEAMS_ENTITLED = true as const;
export const LEGACY_ORG_LAPSED = false as const;

export const LEGACY_REQUIRED_PLAN_NAME = null;

export const LEGACY_ORG_CREDIT_POOL_CAPABLE = true as const;

export function legacyAllCapabilities(): BillingCapability[] {
  return [...BILLING_CAPABILITIES];
}
