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
