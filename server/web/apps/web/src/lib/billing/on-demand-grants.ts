// ---------------------------------------------------------------------------
// Historical allotment ledger reasons.
//
// This module used to apply the recurring monthly allotment (personal and per-org
// membership) lazily at balance read (CAN-1028 / T11) and expire the prior
// cycle's leftover (CAN-1038 / T12). Subscription tiers were removed, so no
// allotment is granted or expired any more, and existing allotment balances
// never expire. Only the reason strings stamped on historical allotment grant
// and expiry rows remain, because ledger history still labels them.
// ---------------------------------------------------------------------------

// Reasons stamped on historical allotment grant and expiry rows. Nothing writes
// them any more; ledger history still labels existing rows with them.

/** Reason stamped on org-membership-allotment grant rows. */
export const MEMBERSHIP_ALLOTMENT_REASON = 'org_membership_credit_allotment';
/** Reason stamped on org-membership-allotment expiry rows. */
export const MEMBERSHIP_ALLOTMENT_EXPIRATION_REASON =
  'org_membership_allotment_expiration';
/** Reason stamped on personal monthly-allotment cancel-expiry rows. */
export const ALLOTMENT_CANCEL_EXPIRATION_REASON =
  'monthly_allotment_cancel_expiration';
/** Reason stamped on org-membership-allotment cancel-expiry rows. */
export const MEMBERSHIP_ALLOTMENT_CANCEL_EXPIRATION_REASON =
  'org_membership_allotment_cancel_expiration';
/** Reason stamped on monthly-allotment grant rows. */
export const MONTHLY_ALLOTMENT_REASON = 'monthly_credit_allotment';
/** Reason stamped on monthly-allotment expiry rows. */
export const ALLOTMENT_EXPIRATION_REASON = 'monthly_allotment_expiration';
