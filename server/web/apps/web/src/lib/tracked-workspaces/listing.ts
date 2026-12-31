import type { OrgProjectPreference } from '@canopy/protocol/org-projects';

export interface GrantDefault {
  defaultListed: boolean;
}

export interface EffectiveGrant {
  effectiveUseGrant: boolean;
  defaultListed: boolean;
}

export function resolveEffectiveGrant(input: {
  directGrant: GrantDefault | null;
  teamGrants: readonly GrantDefault[];
  organizationGrant: boolean;
}): EffectiveGrant {
  const grants = [
    ...(input.directGrant ? [input.directGrant] : []),
    ...input.teamGrants,
  ];
  return {
    effectiveUseGrant: grants.length > 0 || input.organizationGrant === true,
    defaultListed: grants.some((grant) => grant.defaultListed),
  };
}

export function computeListing(input: {
  effectiveUseGrant: boolean;
  defaultListed: boolean;
  preference: OrgProjectPreference;
}): boolean {
  if (!input.effectiveUseGrant) {
    return false;
  }
  return (
    input.preference === 'ADDED' ||
    (input.preference === 'FOLLOW_DEFAULTS' && input.defaultListed)
  );
}
