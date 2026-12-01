import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import { ProfileRole } from '../../../generated/enums';

/**
 * Translates between the onboarding wizard's kebab-case role ids and the
 * database enum. The two vocabularies are kept in step by
 * `src/lib/__tests__/profile-role-enum.test.ts`; this is the only place the
 * mapping is performed, so drift shows up in one spot rather than at every
 * call site.
 */
const ROLE_ENUM_BY_ID: Record<ProfileRoleId, ProfileRole> = {
  'software-engineer': ProfileRole.SOFTWARE_ENGINEER,
  'engineering-leader': ProfileRole.ENGINEERING_LEADER,
  'product-manager': ProfileRole.PRODUCT_MANAGER,
  designer: ProfileRole.DESIGNER,
  founder: ProfileRole.FOUNDER,
  'data-analytics': ProfileRole.DATA_ANALYTICS,
  'marketing-sales': ProfileRole.MARKETING_SALES,
  marketing: ProfileRole.MARKETING,
  sales: ProfileRole.SALES,
  operations: ProfileRole.OPERATIONS,
  support: ProfileRole.SUPPORT,
  'operations-support': ProfileRole.OPERATIONS_SUPPORT,
  student: ProfileRole.STUDENT,
  other: ProfileRole.OTHER,
};

const BY_ROLE_ID = new Map<string, ProfileRole>(
  Object.entries(ROLE_ENUM_BY_ID),
);

/** Returns null for anything that is not a known role id. */
export function toProfileRoleEnum(value: unknown): ProfileRole | null {
  if (typeof value !== 'string') return null;
  return BY_ROLE_ID.get(value) ?? null;
}

const BY_ENUM_MEMBER = new Map<ProfileRole, string>(
  [...BY_ROLE_ID].map(([roleId, member]) => [member, roleId]),
);

/**
 * Enum member back to the onboarding role id.
 *
 * Admin responses must speak the same vocabulary the admin bodies accept:
 * returning `DESIGNER` where the write schema wants `designer` makes a view
 * un-resubmittable, so a client cannot round-trip a plugin it just fetched.
 */
export function toProfileRoleId(role: ProfileRole): string {
  return BY_ENUM_MEMBER.get(role) ?? role;
}
