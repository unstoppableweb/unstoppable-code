/**
 * Subject eligibility predicates, kept in a leaf module.
 *
 * Both the worker (`digest-service`) and the manual enqueue endpoint
 * (`digest-enqueue-service`) have to answer "may this subject receive a
 * digest?", and they must answer it identically — a manual enqueue that
 * accepts a subject the worker will then reject writes a terminal
 * `SKIPPED_INELIGIBLE` tombstone, and fan-out's `NOT EXISTS` dedupe means that
 * period can never produce a real digest afterwards.
 *
 * Living here rather than in `digest-service` keeps the enqueue path off the
 * narrative/crypto/email import graph.
 */

// There are no subscription tiers: every existing user and every existing
// non-personal organization is eligible. The entitlement resolver marks
// exactly those: a user it found carries `freeAccess`, and a real organization
// reads as `billingActive`. An unknown user, an unknown organization and a
// personal organization stay ineligible, as before.

export function isUserDigestEligible(entitlements: {
  freeAccess?: boolean;
}): boolean {
  return entitlements.freeAccess === true;
}

export function isOrgDigestEligible(entitlements: {
  billingActive: boolean;
}): boolean {
  return entitlements.billingActive;
}
