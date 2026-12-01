import type { OrgProjectPreference } from '@canopy/protocol/org-projects';

/**
 * Pure listing rules from plan chapter 02 "Listing and truth ownership":
 *
 *   effectiveUseGrant = direct membership grant OR any current team grant
 *                       OR the organization-wide grant (current members)
 *   defaultListed     = OR(defaultListed among effective grants); the
 *                       organization-wide grant never lists by default
 *   listed            = effectiveUseGrant AND (
 *                         preference == ADDED OR
 *                         (preference == FOLLOW_DEFAULTS AND defaultListed))
 *
 * A preference never grants access: without an effective grant nothing is
 * listed, whatever the member chose earlier.
 */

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
  /** The caller is a current member and the organization-wide grant exists (CAN-3411). */
  organizationGrant: boolean;
}): EffectiveGrant {
  const grants = [
    ...(input.directGrant ? [input.directGrant] : []),
    ...input.teamGrants,
  ];
  return {
    effectiveUseGrant: grants.length > 0 || input.organizationGrant === true,
    // The organization-wide grant makes a project available to add, never
    // listed for everyone: members find it in the catalog and add it.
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
