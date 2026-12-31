export interface CreditsAvailabilitySignal {
  readonly personalEligible: boolean;
  readonly inOrg: boolean;
  readonly orgCreditPoolCovered: boolean;
  readonly orgSpendable: boolean;
  readonly ownerOrganization?: { readonly id: string };
  readonly inconclusive?: boolean;
}

export interface CreditsCoverage {
  readonly canSpendCredits: boolean;
  readonly showContactAdmin: boolean;
  readonly showPurchase: boolean;
}

export function resolveCreditsCoverage(
  availability: CreditsAvailabilitySignal | null,
): CreditsCoverage {
  if (!availability || availability.inconclusive === true) {
    return {
      canSpendCredits: false,
      showContactAdmin: false,
      showPurchase: false,
    };
  }
  const canSpendCredits =
    availability.personalEligible === true ||
    availability.orgSpendable === true;
  const showContactAdmin =
    !canSpendCredits &&
    availability.inOrg === true &&
    availability.orgCreditPoolCovered === true;
  return {
    canSpendCredits,
    showContactAdmin,
    showPurchase: !canSpendCredits && !showContactAdmin,
  };
}

export function creditsBillingOwnerKey(
  availability: CreditsAvailabilitySignal | null,
): string | null {
  if (!availability || availability.inconclusive === true) return null;
  return availability.ownerOrganization
    ? `org:${availability.ownerOrganization.id.toLowerCase()}`
    : 'personal';
}
