import { Prisma } from '../../../generated/client';

export const CLOUD_CHAT_OWNER_ELIGIBILITY = {
  status: 'ACTIVE',
  isAnonymous: false,
  publishRoles: ['DEVELOPER', 'ADMIN'],
  requiresLiveOrganizationMembership: true,
} as const;

export const CLOUD_CHAT_RECIPIENT_ELIGIBILITY = {
  status: 'ACTIVE',
  isAnonymous: false,
  excludesOwner: true,
  requiresLiveOrganizationMembership: true,
} as const;

type UserStatus = 'PENDING' | 'ACTIVE' | 'INACTIVE';
type UserRole = 'VIEWER' | 'DEVELOPER' | 'ADMIN';

export interface CloudChatEligibilitySubject {
  id: number;
  status: UserStatus;
  isAnonymous: boolean;
  organizationIds: readonly number[];
}

interface CloudChatOwnerEligibilitySubject extends CloudChatEligibilitySubject {
  role: UserRole;
}

export type CloudChatOwnerEligibilityResult =
  | 'eligible'
  | 'not-found'
  | 'insufficient-role';

export function evaluateCloudChatOwnerEligibility(
  user: CloudChatOwnerEligibilitySubject,
  organizationId: number,
): CloudChatOwnerEligibilityResult {
  const identityEligibility = evaluateCloudChatOwnerIdentityEligibility(user);
  if (identityEligibility !== 'eligible') return identityEligibility;
  return user.organizationIds.includes(organizationId)
    ? 'eligible'
    : 'not-found';
}

export function evaluateCloudChatOwnerIdentityEligibility(
  user: Omit<CloudChatOwnerEligibilitySubject, 'organizationIds'>,
): CloudChatOwnerEligibilityResult {
  if (
    user.status !== CLOUD_CHAT_OWNER_ELIGIBILITY.status ||
    user.isAnonymous !== CLOUD_CHAT_OWNER_ELIGIBILITY.isAnonymous
  ) {
    return 'not-found';
  }
  return CLOUD_CHAT_OWNER_ELIGIBILITY.publishRoles.some(
    (role) => role === user.role,
  )
    ? 'eligible'
    : 'insufficient-role';
}

export function isCloudChatRecipientEligible(
  user: CloudChatEligibilitySubject,
  organizationId: number,
  ownerUserId: number,
): boolean {
  return (
    isCloudChatRecipientIdentityEligible(user, organizationId) &&
    user.id !== ownerUserId
  );
}

export function isCloudChatRecipientIdentityEligible(
  user: CloudChatEligibilitySubject,
  organizationId: number,
): boolean {
  return (
    user.status === CLOUD_CHAT_RECIPIENT_ELIGIBILITY.status &&
    user.isAnonymous === CLOUD_CHAT_RECIPIENT_ELIGIBILITY.isAnonymous &&
    user.organizationIds.includes(organizationId)
  );
}

export function cloudChatOwnerUserWhere(
  organizationId?: number,
): Prisma.UserWhereInput {
  return {
    status: CLOUD_CHAT_OWNER_ELIGIBILITY.status,
    isAnonymous: CLOUD_CHAT_OWNER_ELIGIBILITY.isAnonymous,
    role: { in: [...CLOUD_CHAT_OWNER_ELIGIBILITY.publishRoles] },
    ...(organizationId === undefined
      ? {}
      : { organizationUsers: { some: { organizationId } } }),
  };
}

export function cloudChatRecipientUserWhere(
  organizationId: number,
  ownerUserId: number,
): Prisma.UserWhereInput {
  return {
    status: CLOUD_CHAT_RECIPIENT_ELIGIBILITY.status,
    isAnonymous: CLOUD_CHAT_RECIPIENT_ELIGIBILITY.isAnonymous,
    id: { not: ownerUserId },
    organizationUsers: { some: { organizationId } },
  };
}

export function cloudChatOwnerEligibilitySql(
  organizationId: number,
): Prisma.Sql {
  return Prisma.sql`
    owner_user.status = ${CLOUD_CHAT_OWNER_ELIGIBILITY.status}::"UserStatus"
    AND owner_user.is_anonymous = ${CLOUD_CHAT_OWNER_ELIGIBILITY.isAnonymous}
    AND owner_user.role IN (
      ${Prisma.join(
        CLOUD_CHAT_OWNER_ELIGIBILITY.publishRoles.map(
          (role) => Prisma.sql`${role}::"UserRole"`,
        ),
      )}
    )
    AND owner_membership.organization_id = ${organizationId}
    AND owner_membership.user_id = owner_user.id
  `;
}

export function cloudChatRecipientEligibilitySql(
  organizationId: number,
  ownerUserId: number,
): Prisma.Sql {
  return Prisma.sql`
    recipient_user.status = ${CLOUD_CHAT_RECIPIENT_ELIGIBILITY.status}::"UserStatus"
    AND recipient_user.is_anonymous = ${CLOUD_CHAT_RECIPIENT_ELIGIBILITY.isAnonymous}
    AND recipient_user.id <> ${ownerUserId}
    AND recipient_membership.organization_id = ${organizationId}
    AND recipient_membership.user_id = recipient_user.id
  `;
}
