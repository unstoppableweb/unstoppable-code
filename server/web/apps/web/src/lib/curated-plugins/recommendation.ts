import type {
  ProfileRole,
  RecommendationScope,
} from '../../../generated/enums';

function expandLegacyRoles(roles: readonly ProfileRole[]): ProfileRole[] {
  return roles.flatMap((role): ProfileRole[] => {
    if (role === 'MARKETING_SALES') return ['MARKETING', 'SALES'];
    if (role === 'OPERATIONS_SUPPORT') return ['OPERATIONS', 'SUPPORT'];
    return [role];
  });
}

export function isRecommendedForRoles(
  scope: RecommendationScope,
  roles: readonly ProfileRole[],
  profileRoles: readonly ProfileRole[],
): boolean {
  if (scope === 'UNIVERSAL') return true;
  if (scope === 'ROLES') {
    const targetedRoles = new Set(expandLegacyRoles(roles));
    return expandLegacyRoles(profileRoles).some((role) =>
      targetedRoles.has(role),
    );
  }
  return false;
}
