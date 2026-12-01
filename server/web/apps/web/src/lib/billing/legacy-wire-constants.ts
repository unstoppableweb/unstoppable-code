// ---------------------------------------------------------------------------
// Constant wire values kept for shipped clients.
//
// The subscription tier system is gone: every signed-in user and organization
// holds every capability, with no plan, trial or lapse. Shipped desktop and
// mobile builds still validate settings bootstrap and entitlements payloads
// with REQUIRED tier-era fields, and treat a missing `freeAccess` as tier mode,
// so the server keeps sending these fields with the constant values below.
//
// Every emitter of a tier-era wire field spreads or reads from this module so
// the compat surface is in one place. Remove it together with the deprecated
// protocol fields once no live build older than the tier removal remains.
// ---------------------------------------------------------------------------

import { BILLING_CAPABILITIES, type BillingCapability } from '@canopy/protocol';

// compat: shipped desktops treat a missing or false `freeAccess` as tier mode.
export const LEGACY_FREE_ACCESS = true as const;

// compat: shipped clients require these keys; no plan or trial exists.
export const LEGACY_PLAN = null;
export const LEGACY_TRIAL = null;
export const LEGACY_ENTITLEMENT_SOURCE = 'none' as const;

// compat: org lapse state is never reported.
export const LEGACY_LAPSE = null;

// compat: an organization always reads as billing-active.
export const LEGACY_BILLING_ACTIVE = true as const;

// compat: every organization holds team features; shipped desktops and the
// settings pages gate org surfaces on these.
export const LEGACY_TEAMS_ENTITLED = true as const;
export const LEGACY_ORG_LAPSED = false as const;

// compat: the plan that would restore a lapsed org. No org lapses, and shipped
// clients render it only on the lapsed state, which allows `null`.
export const LEGACY_REQUIRED_PLAN_NAME = null;

// compat: every non-personal organization may hold a shared credit pool.
export const LEGACY_ORG_CREDIT_POOL_CAPABLE = true as const;

/**
 * compat: every capability, in canonical order. Shipped builds unlock features
 * from this list. A fresh array per call so callers cannot mutate a shared one.
 */
export function legacyAllCapabilities(): BillingCapability[] {
  return [...BILLING_CAPABILITIES];
}
