import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
import { invalidateModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';
import { randomBytes } from 'node:crypto';
import { RecipientSchema } from '@canopy/email-events';
import type { CanopyOrgEnforcedSettings } from '@canopy/protocol';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { isValidInviteCode } from '@/lib/invite-code';
import { inviteUsability } from '@/lib/invites/invite-usability';
import { prisma } from '@/lib/prisma';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { stageMembershipInclusions } from '@/lib/oauth-server/organization-inclusions';
import type { Prisma } from '../../generated/client';
import { canAssignRole, canManageMembers } from '@/lib/teams/team-permissions';
import { requireMembership } from '@/lib/teams/team-service';
import {
  buildOrgEnforcedSettings,
  ORG_ENFORCED_CONFIG_SELECT,
  resolveEnforcementCoverageForOrg,
  resolveEnforcementCoverageForOrgs,
} from '@/lib/teams/team-service';
import {
  isOrganizationRole,
  type IncomingTeamInvitation,
  type OrganizationRole,
} from '@/lib/teams/types';
import { isCanonicalUuid, isUuid } from '@/lib/uuid';
import { findActiveUserByVerifiedEmail } from '@/lib/verified-email-user';

export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const INVITE_RESEND_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const INVITE_RESEND_MIN_REMAINING_MS = 24 * 60 * 60 * 1000;
const INVITE_EMAIL_RATE_LIMIT = 50;
const INVITE_EMAIL_RATE_WINDOW_MS = 60 * 60 * 1000;

export class InviteServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'InviteServiceError';
  }
}

export type InviteDisplayStatus =
  | 'ACTIVE'
  | 'REDEEMED'
  | 'REVOKED'
  | 'DECLINED'
  | 'EXPIRED';

export type InviteSeatPaymentState = 'READY' | 'PROCESSING' | 'FAILED';

export const INVITE_SEAT_PAYMENT_CLAIM_LEASE_MS = 5 * 60 * 1000;

export interface InviteListItem {
  id: string;
  code: string;
  status: InviteDisplayStatus;
  organizationId: string | null;
  organizationName: string | null;
  organizationTeamName: string | null;
  role: OrganizationRole | null;
  invitedEmail: string | null;
  seatPaymentState: InviteSeatPaymentState;
  invitedUserExists: boolean;
  redeemedByName: string | null;
  redeemedByEmail: string | null;
  createdAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  revokedAt: string | null;
  declinedAt: string | null;
}

export interface InviteOrganizationOption {
  id: string;
  name: string;
}

export interface InviteListResult {
  invites: InviteListItem[];
  inviteLimit: number;
  remaining: number;
  organizations: InviteOrganizationOption[];
}

type InviteBrowserSafeFields = Omit<
  InviteListItem,
  'code' | 'invitedUserExists'
>;

export type OrganizationInviteListItem = Omit<InviteBrowserSafeFields, 'id'> & {
  externalId: string;
};

export interface OrganizationInviteListPage {
  items: OrganizationInviteListItem[];
  nextCursor: string | null;
}

export type InviteLanderResult =
  | {
      state: 'valid';
      inviterName: string;
      organizationExternalId: string | null;
      organizationName: string | null;
      organizationTeamName: string | null;
      role: OrganizationRole | null;
      viewerIsMember: boolean;
      enforcedSettings: CanopyOrgEnforcedSettings[];
    }
  | { state: 'invalid' };

export type InviteRedeemOutcome =
  | 'redeemed'
  | 'already-active'
  | 'not-eligible'
  | 'wrong-email'
  | 'invalid';

interface InviteRecordForSafeFields {
  externalId: string;
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'DECLINED';
  expiresAt: Date;
  redeemedAt: Date | null;
  revokedAt: Date | null;
  declinedAt: Date | null;
  createdAt: Date;
  role: OrganizationRole | null;
  invitedEmail: string | null;
  seatPaymentStatus: 'PENDING' | 'SUCCEEDED' | 'FAILED' | null;
  organization: { externalId: string; name: string } | null;
  organizationTeam: { name: string } | null;
  redeemedByUser: { name: string; email: string } | null;
}

interface InviteRecordForList extends InviteRecordForSafeFields {
  code: string;
  inviteEmailOrigin: string | null;
  forExistingUser: boolean;
}

function generateInviteCode(): string {
  return randomBytes(16).toString('base64url');
}

const INVITE_SEAT_PAYMENT_STATE_READY: InviteSeatPaymentState = 'READY';

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export function toInviteDisplayStatus(
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'DECLINED',
  expiresAt: Date,
  now: Date,
): InviteDisplayStatus {
  if (status === 'ACTIVE' && expiresAt.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return status;
}

function toInviteBrowserSafeFields(
  invite: InviteRecordForSafeFields,
  now: Date,
): InviteBrowserSafeFields {
  return {
    id: invite.externalId,
    status: toInviteDisplayStatus(invite.status, invite.expiresAt, now),
    organizationId: invite.organization?.externalId ?? null,
    organizationName: invite.organization?.name ?? null,
    organizationTeamName: invite.organizationTeam?.name ?? null,
    role: invite.role ?? null,
    invitedEmail: invite.invitedEmail ?? null,
    seatPaymentState: INVITE_SEAT_PAYMENT_STATE_READY,
    redeemedByName: invite.redeemedByUser?.name ?? null,
    redeemedByEmail: invite.redeemedByUser?.email ?? null,
    createdAt: invite.createdAt.toISOString(),
    expiresAt: invite.expiresAt.toISOString(),
    redeemedAt: invite.redeemedAt?.toISOString() ?? null,
    revokedAt: invite.revokedAt?.toISOString() ?? null,
    declinedAt: invite.declinedAt?.toISOString() ?? null,
  };
}

function toInviteListItem(
  invite: InviteRecordForList,
  now: Date,
): InviteListItem {
  return {
    ...toInviteBrowserSafeFields(invite, now),
    code: invite.code,
    invitedUserExists: invite.forExistingUser,
  };
}

export async function listInvitesForUser(user: {
  id: number;
  inviteLimit: number;
}): Promise<InviteListResult> {
  const now = new Date();

  const [invites, memberships] = await Promise.all([
    prisma.userInvite.findMany({
      where: { createdByUserId: user.id },
      orderBy: { createdAt: 'desc' },
      include: {
        organization: { select: { externalId: true, name: true } },
        organizationTeam: { select: { name: true } },
        redeemedByUser: { select: { name: true, email: true } },
      },
    }),
    prisma.organizationUser.findMany({
      where: visibleMembershipWhere(user.id),
      include: {
        organization: { select: { externalId: true, name: true } },
      },
    }),
  ]);

  const consumed = invites.filter(
    (invite) => invite.organizationId === null && invite.status !== 'REVOKED',
  ).length;

  return {
    invites: invites.map((invite) => toInviteListItem(invite, now)),
    inviteLimit: user.inviteLimit,
    remaining: Math.max(0, user.inviteLimit - consumed),
    organizations: memberships
      .map((membership) => ({
        id: membership.organization.externalId,
        name: membership.organization.name,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function listOpenOrganizationInvites(
  user: { id: number },
  organizationExternalId: string,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<OrganizationInviteListPage> {
  const membership = await requireMembership(user.id, organizationExternalId);
  if (membership.isPersonal) {
    throw new InviteServiceError(404, 'Organization not found');
  }
  if (!canManageMembers(membership.role)) {
    throw new InviteServiceError(
      403,
      'You do not have permission to view invitations for that organization',
    );
  }

  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new InviteServiceError(400, 'The invitation page limit is invalid');
  }
  const cursor = options.cursor ?? undefined;
  if (cursor !== undefined && !isCanonicalUuid(cursor)) {
    throw new InviteServiceError(
      400,
      'The invitation cursor must be a canonical lowercase UUID',
    );
  }

  const now = new Date();
  const openOrganizationWhere = {
    organizationId: membership.orgId,
    ...(membership.role === 'OWNER' ? {} : { createdByUserId: user.id }),
    status: 'ACTIVE' as const,
    expiresAt: { gt: now },
  };

  if (cursor !== undefined) {
    const cursorInvite = await prisma.userInvite.findFirst({
      where: {
        ...openOrganizationWhere,
        externalId: cursor,
      },
      select: { externalId: true },
    });
    if (!cursorInvite) {
      throw new InviteServiceError(400, 'The invitation cursor is invalid');
    }
  }

  const invites = await prisma.userInvite.findMany({
    where: openOrganizationWhere,
    orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
    ...(cursor === undefined
      ? {}
      : { cursor: { externalId: cursor }, skip: 1 }),
    select: {
      externalId: true,
      status: true,
      createdAt: true,
      expiresAt: true,
      redeemedAt: true,
      revokedAt: true,
      declinedAt: true,
      role: true,
      invitedEmail: true,
      seatPaymentStatus: true,
      organization: { select: { externalId: true, name: true } },
      organizationTeam: { select: { name: true } },
      redeemedByUser: { select: { name: true, email: true } },
    },
  });
  const hasMore = invites.length > limit;
  const pageInvites = invites.slice(0, limit);

  return {
    items: pageInvites.map((invite) => {
      const { id, ...safeFields } = toInviteBrowserSafeFields(invite, now);
      return { ...safeFields, externalId: id };
    }),
    nextCursor:
      hasMore && pageInvites.length > 0
        ? (pageInvites[pageInvites.length - 1]?.externalId ?? null)
        : null,
  };
}

function normalizeInviteEmail(value: unknown): string {
  const normalized = normalizeEmailAddress(value);
  if (
    normalized === null ||
    !RecipientSchema.safeParse({ email: normalized, name: null }).success
  ) {
    throw new InviteServiceError(400, 'A valid email is required');
  }
  return normalized;
}

export interface CreateInviteResult {
  invite: InviteListItem;
  created: boolean;
  emailSendAllowed: boolean;
  emailDeliveryOrigin: string | null;
  resendReservation: InviteResendReservation | null;
  seatPaymentReservation: InviteSeatPaymentReservation | null;
  seatPaymentGatePreserved: boolean;
  seatPaymentGateReclaimed: boolean;
}

export interface InviteResendReservation {
  inviteExternalId: string;
  previousExpiresAt: Date;
  previousEmailQueuedAt: Date | null;
  previousEmailDeliveryOrigin?: string | null;
  previousSeatEmailDeliveryStatus: 'PENDING' | 'PUBLISHING' | 'QUEUED' | null;
  previousSeatEmailClaimedAt: Date | null;
  reservedAt: Date;
}

export interface InviteSeatPaymentReservation {
  inviteExternalId: string;
  previousExpiresAt: Date;
  previousEmailQueuedAt: Date | null;
  previousEmailDeliveryOrigin?: string | null;
  previousSeatPaymentIntentId: string | null;
  previousSeatPaymentStatus: 'PENDING' | 'SUCCEEDED' | 'FAILED' | null;
  previousSeatPaymentKey: string | null;
  previousSeatPaymentClaimedAt?: Date | null;
  previousSeatEmailDeliveryStatus: 'PENDING' | 'PUBLISHING' | 'QUEUED' | null;
  previousSeatEmailClaimedAt: Date | null;
}

export interface CreateInviteOptions {
  externalId?: string;
  onOrganizationTransaction?: (
    tx: Prisma.TransactionClient,
    organizationId: number,
  ) => Promise<void>;
  onCommit?: (
    tx: Prisma.TransactionClient,
    resource: { kind: 'organization_invitation'; externalId: string },
    commitState?: {
      seatPaymentGateOwned: boolean;
      seatPaymentGatePreserved: boolean;
      emailClaimedAt: Date | null;
    },
  ) => Promise<void>;
  seatPaymentGate?: boolean;
  emailDeliveryOrigin?: string | null;
}

export interface CreateInviteInput {
  organizationId?: string | null;
  organizationTeamId?: string | null;
  role?: OrganizationRole | null;
  email?: string | null;
  createdIp?: string | null;
}

export async function createInviteDetailed(
  user: { id: number },
  input: CreateInviteInput,
  options: CreateInviteOptions = {},
): Promise<CreateInviteResult> {
  const organizationExternalId =
    input.organizationId != null && input.organizationId !== ''
      ? input.organizationId
      : null;

  if (
    options.externalId !== undefined &&
    !isCanonicalUuid(options.externalId)
  ) {
    throw new InviteServiceError(400, 'Invitation ID must be a canonical UUID');
  }
  if (
    organizationExternalId === null &&
    (options.externalId !== undefined || options.onCommit !== undefined)
  ) {
    throw new InviteServiceError(
      400,
      'MCP invitation commit options require an organization invitation',
    );
  }

  let teamExternalId: string | null = null;
  let invitedEmail: string | null = null;
  let invitedRole: OrganizationRole | null = null;

  if (organizationExternalId !== null) {
    if (!isUuid(organizationExternalId)) {
      throw new InviteServiceError(400, 'Organization not found');
    }

    invitedEmail = normalizeInviteEmail(input.email);
    invitedRole = input.role ?? 'MEMBER';
    if (!isOrganizationRole(invitedRole) || invitedRole === 'OWNER') {
      throw new InviteServiceError(400, 'Invalid invite role');
    }

    teamExternalId =
      input.organizationTeamId != null && input.organizationTeamId !== ''
        ? input.organizationTeamId
        : null;
    if (teamExternalId !== null && !isUuid(teamExternalId)) {
      throw new InviteServiceError(400, 'Sub-team not found');
    }
  }

  let invitedUserExists = false;
  let invitedUserId: number | null = null;
  if (organizationExternalId !== null && invitedEmail !== null) {
    const existingUser = await findActiveUserByVerifiedEmail(invitedEmail);
    invitedUserExists = existingUser != null;
    invitedUserId = existingUser?.id ?? null;
  }

  let reusedExisting = false;
  let emailSendAllowed = true;
  let resendReservation: InviteResendReservation | null = null;
  let seatPaymentReservation: InviteSeatPaymentReservation | null = null;
  let seatPaymentGatePreserved = false;
  let seatPaymentGateReclaimed = false;

  const runCreate = async (code: string): Promise<InviteRecordForList> => {
    const now = new Date();
    reusedExisting = false;
    emailSendAllowed = true;
    resendReservation = null;
    seatPaymentReservation = null;
    seatPaymentGatePreserved = false;
    seatPaymentGateReclaimed = false;
    return prisma.$transaction(async (tx) => {
      const lockedUser = await tx.user.update({
        where: { id: user.id },
        data: { updatedAt: now },
        select: { inviteLimit: true },
      });

      let organizationInternalId: number | null = null;
      let organizationTeamInternalId: number | null = null;
      if (organizationExternalId !== null) {
        const membership = await tx.organizationUser.findFirst({
          where: {
            userId: user.id,
            organization: {
              externalId: organizationExternalId,
              personalOwnerUserId: null,
              deletedAt: null,
            },
          },
          include: { organization: { select: { id: true } } },
        });

        if (!membership) {
          throw new InviteServiceError(
            403,
            'You are not a member of that organization',
          );
        }

        if (!canManageMembers(membership.role)) {
          throw new InviteServiceError(
            403,
            'You do not have permission to invite members to that organization',
          );
        }

        if (
          invitedRole === null ||
          !canAssignRole(membership.role, 'MEMBER', invitedRole)
        ) {
          throw new InviteServiceError(
            403,
            'You do not have permission to invite someone with this role',
          );
        }

        organizationInternalId = membership.organization.id;

        if (invitedUserId !== null) {
          const existingTargetMembership = await tx.organizationUser.findUnique(
            {
              where: {
                organizationId_userId: {
                  organizationId: organizationInternalId,
                  userId: invitedUserId,
                },
              },
              select: { userId: true },
            },
          );
          if (existingTargetMembership !== null) {
            throw new InviteServiceError(
              409,
              'That person is already a member of this organization',
            );
          }
        }

        if (teamExternalId !== null) {
          const team = await tx.organizationTeam.findFirst({
            where: {
              organizationId: organizationInternalId,
              externalId: teamExternalId,
            },
            select: { id: true },
          });
          if (!team) {
            throw new InviteServiceError(400, 'Sub-team not found');
          }
          organizationTeamInternalId = team.id;
        }

        if (organizationInternalId !== null) {
          await options.onOrganizationTransaction?.(tx, organizationInternalId);
        }

        const existingActive = await tx.userInvite.findFirst({
          where: {
            createdByUserId: user.id,
            organizationId: organizationInternalId,
            invitedEmail,
            status: 'ACTIVE',
            expiresAt: { gt: now },
          },
          include: {
            organization: { select: { externalId: true, name: true } },
            organizationTeam: { select: { name: true } },
            redeemedByUser: { select: { name: true, email: true } },
          },
        });
        if (existingActive) {
          const existingRole = existingActive.role ?? 'MEMBER';
          if (
            existingRole !== invitedRole ||
            existingActive.organizationTeamId !== organizationTeamInternalId
          ) {
            throw new InviteServiceError(
              409,
              'An active invitation already exists with a different role or team. Revoke it before creating another.',
            );
          }
          reusedExisting = true;
          const reclaimingStalePiLessPayment =
            options.seatPaymentGate === true &&
            existingActive.seatPaymentStatus === 'PENDING' &&
            existingActive.seatPaymentIntentId === null &&
            (existingActive.seatPaymentClaimedAt === null ||
              existingActive.seatPaymentClaimedAt.getTime() <=
                now.getTime() - INVITE_SEAT_PAYMENT_CLAIM_LEASE_MS);
          const hasInFlightSeatPaymentOrDelivery =
            options.seatPaymentGate === true &&
            !reclaimingStalePiLessPayment &&
            existingActive.seatPaymentStatus !== 'FAILED' &&
            (existingActive.seatPaymentStatus === 'PENDING' ||
              existingActive.seatEmailDeliveryStatus === 'PENDING' ||
              existingActive.seatEmailDeliveryStatus === 'PUBLISHING');
          if (hasInFlightSeatPaymentOrDelivery) {
            emailSendAllowed = false;
            seatPaymentGatePreserved = true;
            await options.onCommit?.(
              tx,
              {
                kind: 'organization_invitation',
                externalId: existingActive.externalId,
              },
              {
                seatPaymentGateOwned: false,
                seatPaymentGatePreserved: true,
                emailClaimedAt: null,
              },
            );
            return existingActive;
          }
          seatPaymentGateReclaimed = reclaimingStalePiLessPayment;
          const previousEmailQueuedAt = existingActive.emailQueuedAt ?? null;
          emailSendAllowed = reclaimingStalePiLessPayment
            ? options.emailDeliveryOrigin !== null
            : previousEmailQueuedAt === null ||
              now.getTime() - previousEmailQueuedAt.getTime() >=
                INVITE_RESEND_COOLDOWN_MS;
          const accountStateChanged =
            existingActive.forExistingUser !== invitedUserExists;
          const extendExpiration =
            emailSendAllowed &&
            existingActive.expiresAt.getTime() - now.getTime() <
              INVITE_RESEND_MIN_REMAINING_MS;

          if (emailSendAllowed) {
            resendReservation = {
              inviteExternalId: existingActive.externalId,
              previousExpiresAt: existingActive.expiresAt,
              previousEmailQueuedAt,
              previousEmailDeliveryOrigin:
                existingActive.inviteEmailOrigin ?? null,
              previousSeatEmailDeliveryStatus:
                existingActive.seatEmailDeliveryStatus ?? null,
              previousSeatEmailClaimedAt:
                existingActive.seatEmailClaimedAt ?? null,
              reservedAt: now,
            };
          }

          if (options.seatPaymentGate === true) {
            seatPaymentReservation = {
              inviteExternalId: existingActive.externalId,
              previousExpiresAt: existingActive.expiresAt,
              previousEmailQueuedAt,
              previousEmailDeliveryOrigin:
                existingActive.inviteEmailOrigin ?? null,
              previousSeatPaymentIntentId:
                existingActive.seatPaymentIntentId ?? null,
              previousSeatPaymentStatus:
                existingActive.seatPaymentStatus ?? null,
              previousSeatPaymentKey: existingActive.seatPaymentKey ?? null,
              previousSeatPaymentClaimedAt:
                existingActive.seatPaymentClaimedAt ?? null,
              previousSeatEmailDeliveryStatus:
                existingActive.seatEmailDeliveryStatus ?? null,
              previousSeatEmailClaimedAt:
                existingActive.seatEmailClaimedAt ?? null,
            };
          }

          if (
            emailSendAllowed ||
            accountStateChanged ||
            options.seatPaymentGate === true
          ) {
            const refreshedInvite = await tx.userInvite.update({
              where: { id: existingActive.id },
              data: {
                ...(accountStateChanged
                  ? { forExistingUser: invitedUserExists }
                  : {}),
                ...(emailSendAllowed
                  ? {
                      emailQueuedAt: null,
                      ...(options.emailDeliveryOrigin === undefined
                        ? {}
                        : {
                            inviteEmailOrigin:
                              options.emailDeliveryOrigin ?? null,
                          }),
                      seatEmailDeliveryStatus:
                        options.emailDeliveryOrigin === null
                          ? null
                          : options.seatPaymentGate === true
                            ? ('PENDING' as const)
                            : ('PUBLISHING' as const),
                      seatEmailClaimedAt:
                        options.emailDeliveryOrigin === null ||
                        options.seatPaymentGate === true
                          ? null
                          : now,
                    }
                  : {}),
                ...(extendExpiration
                  ? { expiresAt: new Date(now.getTime() + INVITE_TTL_MS) }
                  : {}),
                ...(options.seatPaymentGate === true
                  ? {
                      seatPaymentIntentId: null,
                      seatPaymentStatus: 'PENDING' as const,
                      seatPaymentKey: reclaimingStalePiLessPayment
                        ? existingActive.seatPaymentKey
                        : null,
                      seatPaymentClaimedAt: now,
                      seatEmailDeliveryStatus:
                        emailSendAllowed && options.emailDeliveryOrigin !== null
                          ? ('PENDING' as const)
                          : null,
                      seatEmailClaimedAt: null,
                    }
                  : {}),
              },
              include: {
                organization: { select: { externalId: true, name: true } },
                organizationTeam: { select: { name: true } },
                redeemedByUser: { select: { name: true, email: true } },
              },
            });
            await options.onCommit?.(
              tx,
              {
                kind: 'organization_invitation',
                externalId: refreshedInvite.externalId,
              },
              {
                seatPaymentGateOwned: options.seatPaymentGate === true,
                seatPaymentGatePreserved: false,
                emailClaimedAt:
                  options.seatPaymentGate === true &&
                  emailSendAllowed &&
                  typeof options.emailDeliveryOrigin === 'string'
                    ? now
                    : null,
              },
            );
            return refreshedInvite;
          }
          await options.onCommit?.(
            tx,
            {
              kind: 'organization_invitation',
              externalId: existingActive.externalId,
            },
            {
              seatPaymentGateOwned: false,
              seatPaymentGatePreserved: false,
              emailClaimedAt: null,
            },
          );
          return existingActive;
        }
      }

      if (organizationInternalId !== null) {
        const recentOrganizationInvites = await tx.userInvite.count({
          where: {
            createdByUserId: user.id,
            organizationId: organizationInternalId,
            createdAt: {
              gte: new Date(now.getTime() - INVITE_EMAIL_RATE_WINDOW_MS),
            },
          },
        });
        if (recentOrganizationInvites >= INVITE_EMAIL_RATE_LIMIT) {
          throw new InviteServiceError(
            429,
            'Too many organization invitations. Try again later.',
          );
        }
      }

      if (organizationExternalId === null) {
        const consumed = await tx.userInvite.count({
          where: {
            createdByUserId: user.id,
            organizationId: null,
            status: { not: 'REVOKED' },
          },
        });

        if (consumed >= lockedUser.inviteLimit) {
          throw new InviteServiceError(409, 'Invite limit reached');
        }
      }

      const createdInvite = await tx.userInvite.create({
        data: {
          ...(options.externalId === undefined
            ? {}
            : { externalId: options.externalId }),
          code,
          expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
          createdByUserId: user.id,
          organizationId: organizationInternalId,
          organizationTeamId: organizationTeamInternalId,
          role: invitedRole,
          invitedEmail,
          forExistingUser: invitedUserExists,
          createdByIp: input.createdIp ?? null,
          emailQueuedAt: null,
          ...(organizationInternalId !== null &&
          options.emailDeliveryOrigin !== undefined
            ? { inviteEmailOrigin: options.emailDeliveryOrigin ?? null }
            : {}),
          ...(organizationInternalId !== null &&
          options.seatPaymentGate !== true
            ? {
                seatEmailDeliveryStatus:
                  options.emailDeliveryOrigin === null
                    ? null
                    : ('PUBLISHING' as const),
                seatEmailClaimedAt:
                  options.emailDeliveryOrigin === null ? null : now,
              }
            : {}),
          ...(organizationInternalId !== null &&
          options.seatPaymentGate === true
            ? {
                seatPaymentStatus: 'PENDING' as const,
                seatPaymentClaimedAt: now,
                seatEmailDeliveryStatus:
                  options.emailDeliveryOrigin === null
                    ? null
                    : ('PENDING' as const),
                emailQueuedAt: null,
              }
            : {}),
        },
        include: {
          organization: { select: { externalId: true, name: true } },
          organizationTeam: { select: { name: true } },
          redeemedByUser: { select: { name: true, email: true } },
        },
      });
      if (organizationInternalId !== null) {
        resendReservation = {
          inviteExternalId: createdInvite.externalId,
          previousExpiresAt: createdInvite.expiresAt,
          previousEmailQueuedAt: null,
          previousEmailDeliveryOrigin: null,
          previousSeatEmailDeliveryStatus: null,
          previousSeatEmailClaimedAt: null,
          reservedAt: now,
        };
      }
      if (organizationInternalId !== null && options.seatPaymentGate === true) {
        seatPaymentReservation = {
          inviteExternalId: createdInvite.externalId,
          previousExpiresAt: createdInvite.expiresAt,
          previousEmailQueuedAt: null,
          previousEmailDeliveryOrigin: null,
          previousSeatPaymentIntentId: null,
          previousSeatPaymentStatus: null,
          previousSeatPaymentKey: null,
          previousSeatPaymentClaimedAt: null,
          previousSeatEmailDeliveryStatus: null,
          previousSeatEmailClaimedAt: null,
        };
      }
      await options.onCommit?.(
        tx,
        {
          kind: 'organization_invitation',
          externalId: createdInvite.externalId,
        },
        {
          seatPaymentGateOwned: options.seatPaymentGate === true,
          seatPaymentGatePreserved: false,
          emailClaimedAt:
            options.seatPaymentGate === true &&
            typeof options.emailDeliveryOrigin === 'string'
              ? now
              : null,
        },
      );
      return createdInvite;
    });
  };

  let invite: InviteRecordForList;
  try {
    invite = await runCreate(generateInviteCode());
  } catch (error) {
    if (isUniqueConstraintError(error) && options.externalId === undefined) {
      invite = await runCreate(generateInviteCode());
    } else {
      throw error;
    }
  }

  return {
    invite: toInviteListItem(invite, new Date()),
    created: !reusedExisting,
    emailSendAllowed,
    emailDeliveryOrigin:
      organizationExternalId === null
        ? null
        : (options.emailDeliveryOrigin ?? null),
    resendReservation,
    seatPaymentReservation,
    seatPaymentGatePreserved,
    seatPaymentGateReclaimed,
  };
}

export async function restoreInviteResendReservation(
  user: { id: number },
  reservation: InviteResendReservation,
): Promise<boolean> {
  const result = await prisma.userInvite.updateMany({
    where: {
      externalId: reservation.inviteExternalId,
      createdByUserId: user.id,
      status: 'ACTIVE',
      emailQueuedAt: null,
      seatEmailDeliveryStatus: 'PUBLISHING',
      seatEmailClaimedAt: reservation.reservedAt,
    },
    data: {
      expiresAt: reservation.previousExpiresAt,
      emailQueuedAt: reservation.previousEmailQueuedAt,
      inviteEmailOrigin: reservation.previousEmailDeliveryOrigin ?? null,
      seatEmailDeliveryStatus: reservation.previousSeatEmailDeliveryStatus,
      seatEmailClaimedAt: reservation.previousSeatEmailClaimedAt,
    },
  });
  return result.count === 1;
}

export async function completeInviteEmailPublication(
  user: { id: number },
  reservation: InviteResendReservation,
): Promise<boolean> {
  const result = await prisma.userInvite.updateMany({
    where: {
      externalId: reservation.inviteExternalId,
      createdByUserId: user.id,
      status: 'ACTIVE',
      emailQueuedAt: null,
      seatEmailDeliveryStatus: 'PUBLISHING',
      seatEmailClaimedAt: reservation.reservedAt,
    },
    data: {
      emailQueuedAt: new Date(),
      seatEmailDeliveryStatus: 'QUEUED',
      seatEmailClaimedAt: null,
    },
  });
  return result.count === 1;
}

export async function createInvite(
  user: { id: number },
  input: CreateInviteInput,
): Promise<InviteListItem> {
  const { invite } = await createInviteDetailed(user, input);
  return invite;
}

export async function revokeInvite(
  user: { id: number },
  inviteId: string,
): Promise<void> {
  if (!isUuid(inviteId)) {
    throw new InviteServiceError(404, 'Invite not found');
  }

  const result = await prisma.userInvite.updateMany({
    where: {
      externalId: inviteId,
      createdByUserId: user.id,
      status: 'ACTIVE',
    },
    data: {
      status: 'REVOKED',
      revokedAt: new Date(),
    },
  });

  if (result.count === 0) {
    throw new InviteServiceError(404, 'Invite not found');
  }
}

export async function revokeOrganizationInvite(
  user: { id: number },
  organizationExternalId: string,
  inviteExternalId: string,
): Promise<{ externalId: string; status: 'REVOKED' }> {
  if (
    !isCanonicalUuid(organizationExternalId) ||
    !isCanonicalUuid(inviteExternalId)
  ) {
    throw new InviteServiceError(404, 'Invite not found');
  }

  const membership = await requireMembership(user.id, organizationExternalId);
  if (membership.isPersonal) {
    throw new InviteServiceError(404, 'Invite not found');
  }
  if (!canManageMembers(membership.role)) {
    throw new InviteServiceError(
      403,
      'You do not have permission to revoke invitations for that organization',
    );
  }

  const now = new Date();
  const invitationScope = {
    externalId: inviteExternalId,
    organization: {
      externalId: organizationExternalId,
      personalOwnerUserId: null,
      deletedAt: null,
    },
    ...(membership.role === 'OWNER' ? {} : { createdByUserId: user.id }),
  };
  const update = await prisma.userInvite.updateMany({
    where: {
      ...invitationScope,
      status: 'ACTIVE',
      expiresAt: { gt: now },
    },
    data: { status: 'REVOKED', revokedAt: now },
  });

  if (update.count === 1) {
    return { externalId: inviteExternalId, status: 'REVOKED' };
  }

  const current = await prisma.userInvite.findFirst({
    where: invitationScope,
    select: { status: true },
  });
  if (current?.status === 'REVOKED') {
    return { externalId: inviteExternalId, status: 'REVOKED' };
  }
  throw new InviteServiceError(404, 'Invite not found');
}

async function resolveInviteViewerMembership(
  email: string,
  organizationId: number,
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  return user ? isExistingOrgMember(user.id, organizationId) : false;
}

export async function getInviteForLander(
  code: string,
  viewer?: { email: string },
): Promise<InviteLanderResult> {
  if (!isValidInviteCode(code)) {
    return { state: 'invalid' };
  }

  const invite = await prisma.userInvite.findUnique({
    where: { code },
    include: {
      createdByUser: { select: { name: true } },
      organization: {
        select: {
          externalId: true,
          name: true,
          config: { select: ORG_ENFORCED_CONFIG_SELECT },
        },
      },
      organizationTeam: { select: { name: true } },
    },
  });

  if (
    !invite ||
    invite.status !== 'ACTIVE' ||
    invite.expiresAt.getTime() <= Date.now()
  ) {
    return { state: 'invalid' };
  }

  const [coverage, viewerIsMember] = await Promise.all([
    invite.organization
      ? resolveEnforcementCoverageForOrg(invite.organization.externalId)
      : undefined,
    viewer && invite.organization && invite.organizationId !== null
      ? resolveInviteViewerMembership(viewer.email, invite.organizationId)
      : false,
  ]);

  const enforced = invite.organization
    ? buildOrgEnforcedSettings(
        invite.organization.externalId,
        invite.organization.name,
        invite.organization.config,
        coverage,
      )
    : null;

  return {
    state: 'valid',
    inviterName: invite.createdByUser.name,
    organizationExternalId: invite.organization?.externalId ?? null,
    organizationName: invite.organization?.name ?? null,
    organizationTeamName: invite.organizationTeam?.name ?? null,
    role: invite.role ?? (invite.organization ? 'MEMBER' : null),
    viewerIsMember,
    enforcedSettings: enforced ? [enforced] : [],
  };
}

type InviteTransactionClient = Prisma.TransactionClient;

async function joinOrganizationFromInvite(
  tx: InviteTransactionClient,
  params: {
    organizationId: number;
    organizationTeamId: number | null;
    userId: number;
    role: OrganizationRole;
    now: Date;
  },
): Promise<void> {
  const organization = await tx.organization.findUnique({
    where: { id: params.organizationId },
    select: { externalId: true, personalOwnerUserId: true },
  });
  if (!organization) {
    throw new InviteServiceError(404, 'Organization not found');
  }

  await tx.organizationUser.createMany({
    data: [
      {
        organizationId: params.organizationId,
        userId: params.userId,
        role: params.role,
      },
    ],
    skipDuplicates: true,
  });

  if (organization.personalOwnerUserId === null) {
    await stageMembershipInclusions(tx, {
      userId: params.userId,
      organization: {
        id: params.organizationId,
        externalId: organization.externalId,
      },
      catalog: MCP_POLICY_CATALOG,
      now: params.now,
    });
  }

  if (params.organizationTeamId !== null) {
    await tx.organizationTeamUser.createMany({
      data: [
        {
          organizationTeamId: params.organizationTeamId,
          userId: params.userId,
        },
      ],
      skipDuplicates: true,
    });
  }
}

type ExistingUserClaimClient = Prisma.TransactionClient;

interface ExistingUserInviteForJoin {
  id: number;
  organizationId: number | null;
  organizationTeamId: number | null;
  role: OrganizationRole | null;
}

export type InviteOrgJoinAuthorizer = (
  orgExternalId: string,
  client: Prisma.TransactionClient,
) => Promise<void>;

async function isAlreadyOrgMember(
  tx: Prisma.TransactionClient,
  organizationId: number,
  userId: number,
): Promise<boolean> {
  const existing = await tx.organizationUser.findFirst({
    where: { organizationId, userId },
    select: { userId: true },
  });
  return existing !== null;
}

async function authorizeOrgJoinInTransaction(
  tx: Prisma.TransactionClient,
  organizationId: number,
  authorize: InviteOrgJoinAuthorizer | undefined,
): Promise<void> {
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: { externalId: true, personalOwnerUserId: true },
  });
  if (!org || org.personalOwnerUserId != null) {
    throw new InviteServiceError(404, 'Organization not found');
  }
  if (authorize) await authorize(org.externalId, tx);
}

async function claimAndJoinExistingActiveUser(
  tx: ExistingUserClaimClient,
  params: {
    invite: ExistingUserInviteForJoin;
    userId: number;
    redeemedByIp?: string | null;
  },
): Promise<'redeemed' | 'already-active' | 'invalid'> {
  const { invite } = params;
  if (invite.organizationId === null) {
    return 'already-active';
  }

  const alreadyMember = await tx.organizationUser.findFirst({
    where: { organizationId: invite.organizationId, userId: params.userId },
  });
  if (alreadyMember) {
    return 'already-active';
  }

  const now = new Date();
  const claim = await tx.userInvite.updateMany({
    where: { id: invite.id, status: 'ACTIVE', expiresAt: { gt: now } },
    data: {
      status: 'REDEEMED',
      acceptedByUserId: params.userId,
      redeemedAt: now,
      redeemedByIp: params.redeemedByIp ?? null,
    },
  });
  if (claim.count === 0) {
    return 'invalid';
  }

  await joinOrganizationFromInvite(tx, {
    organizationId: invite.organizationId,
    organizationTeamId: invite.organizationTeamId,
    userId: params.userId,
    role: invite.role ?? 'MEMBER',
    now,
  });

  return 'redeemed';
}

export async function getVerifiedEmailsForUser(user: {
  id: number;
  email: string;
  emailVerified: boolean;
}): Promise<Set<string>> {
  const rows = await prisma.userVerifiedEmail.findMany({
    where: { userId: user.id },
    select: { email: true },
  });

  const verified = new Set<string>();
  if (user.emailVerified) {
    verified.add(user.email.toLowerCase());
  }
  for (const row of rows) {
    verified.add(row.email.toLowerCase());
  }
  return verified;
}

export async function redeemInvite(input: {
  code: string;
  user: {
    id: number;
    status: 'PENDING' | 'ACTIVE' | 'INACTIVE';
    email: string;
    emailVerified: boolean;
  };
  redeemedByIp?: string | null;
  authorizeOrgJoin?: InviteOrgJoinAuthorizer;
}): Promise<InviteRedeemOutcome> {
  if (input.user.status === 'INACTIVE') {
    return 'not-eligible';
  }

  if (!isValidInviteCode(input.code)) {
    return 'invalid';
  }

  const verifiedEmails = await getVerifiedEmailsForUser(input.user);

  const outcome: InviteRedeemOutcome = await prisma.$transaction(async (tx) => {
    const invite = await tx.userInvite.findUnique({
      where: { code: input.code },
    });

    if (!invite) {
      return 'invalid';
    }

    const now = new Date();
    const usability = inviteUsability(invite, verifiedEmails, now);
    if (usability === 'wrong-email') {
      return 'wrong-email';
    }

    const inviteRole: OrganizationRole = invite.role ?? 'MEMBER';

    if (input.user.status === 'ACTIVE') {
      if (
        invite.organizationId !== null &&
        !(await isAlreadyOrgMember(tx, invite.organizationId, input.user.id))
      ) {
        await authorizeOrgJoinInTransaction(
          tx,
          invite.organizationId,
          input.authorizeOrgJoin,
        );
      }
      return claimAndJoinExistingActiveUser(tx, {
        invite,
        userId: input.user.id,
        redeemedByIp: input.redeemedByIp,
      });
    }

    if (usability === 'unusable') {
      return 'invalid';
    }
    const claim = await tx.userInvite.updateMany({
      where: {
        id: invite.id,
        status: 'ACTIVE',
        expiresAt: { gt: now },
      },
      data: {
        status: 'REDEEMED',
        redeemedByUserId: input.user.id,
        acceptedByUserId: input.user.id,
        redeemedAt: now,
        redeemedByIp: input.redeemedByIp ?? null,
      },
    });

    if (claim.count === 0) {
      return 'invalid';
    }

    const activation = await tx.user.updateMany({
      where: { id: input.user.id, status: 'PENDING' },
      data: {
        status: 'ACTIVE',
        invitedByUserId: invite.createdByUserId,
      },
    });

    if (activation.count === 0) {
      throw new InviteServiceError(409, 'User is no longer eligible');
    }

    if (invite.organizationId !== null) {
      await authorizeOrgJoinInTransaction(
        tx,
        invite.organizationId,
        input.authorizeOrgJoin,
      );
      await joinOrganizationFromInvite(tx, {
        organizationId: invite.organizationId,
        organizationTeamId: invite.organizationTeamId,
        userId: input.user.id,
        role: inviteRole,
        now,
      });
    }

    return 'redeemed';
  });
  invalidateModelPolicyForUser(input.user.id);
  return outcome;
}

export async function listIncomingInvitesForUser(user: {
  id: number;
  email: string;
  emailVerified: boolean;
}): Promise<IncomingTeamInvitation[]> {
  const verifiedEmails = await getVerifiedEmailsForUser(user);
  if (verifiedEmails.size === 0) {
    return [];
  }

  const now = new Date();
  const [invites, memberships] = await Promise.all([
    prisma.userInvite.findMany({
      where: {
        status: 'ACTIVE',
        expiresAt: { gt: now },
        organizationId: { not: null },
        invitedEmail: { in: [...verifiedEmails], mode: 'insensitive' },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        organization: {
          select: {
            id: true,
            externalId: true,
            name: true,
            config: { select: ORG_ENFORCED_CONFIG_SELECT },
          },
        },
        organizationTeam: { select: { name: true } },
        createdByUser: { select: { name: true } },
      },
    }),
    prisma.organizationUser.findMany({
      where: visibleMembershipWhere(user.id),
      select: { organizationId: true },
    }),
  ]);

  const memberOrgIds = new Set(
    memberships.map((membership) => membership.organizationId),
  );

  const liveInvites = invites.filter(
    (invite) =>
      invite.organization !== null && !memberOrgIds.has(invite.organization.id),
  );

  const coverageByOrg = await resolveEnforcementCoverageForOrgs(
    liveInvites.flatMap((invite) =>
      invite.organization ? [invite.organization.externalId] : [],
    ),
  );

  const result: IncomingTeamInvitation[] = [];
  for (const invite of liveInvites) {
    if (invite.organization === null) {
      continue;
    }
    const enforced = buildOrgEnforcedSettings(
      invite.organization.externalId,
      invite.organization.name,
      invite.organization.config,
      coverageByOrg.get(invite.organization.externalId),
    );
    result.push({
      id: invite.externalId,
      organizationId: invite.organization.externalId,
      organizationName: invite.organization.name,
      organizationTeamName: invite.organizationTeam?.name ?? null,
      role: invite.role ?? 'MEMBER',
      invitedByName: invite.createdByUser.name,
      createdAt: invite.createdAt.toISOString(),
      expiresAt: invite.expiresAt.toISOString(),
      ...(enforced ? { enforcedSettings: [enforced] } : {}),
    });
  }
  return result;
}

export async function resolveClaimableInviteOrgExternalId(
  user: { id: number; email: string; emailVerified: boolean },
  inviteExternalId: string,
): Promise<string | null> {
  if (!isUuid(inviteExternalId)) {
    return null;
  }

  const invite = await prisma.userInvite.findUnique({
    where: { externalId: inviteExternalId },
    include: { organization: { select: { externalId: true } } },
  });

  if (
    !invite ||
    invite.status !== 'ACTIVE' ||
    invite.organizationId === null ||
    invite.organization === null ||
    invite.expiresAt.getTime() <= Date.now() ||
    invite.invitedEmail === null
  ) {
    return null;
  }

  const verifiedEmails = await getVerifiedEmailsForUser(user);
  if (!verifiedEmails.has(invite.invitedEmail.toLowerCase())) {
    return null;
  }

  if (await isExistingOrgMember(user.id, invite.organizationId)) {
    return null;
  }

  return invite.organization.externalId;
}

async function isExistingOrgMember(
  userId: number,
  organizationId: number,
): Promise<boolean> {
  const existing = await prisma.organizationUser.findFirst({
    where: { userId, organizationId },
    select: { userId: true },
  });
  return existing !== null;
}

export async function resolveRedeemableInviteOrgExternalId(
  code: string,
  user?: { id: number },
): Promise<string | null> {
  if (!isValidInviteCode(code)) {
    return null;
  }

  const invite = await prisma.userInvite.findUnique({
    where: { code },
    include: { organization: { select: { externalId: true } } },
  });

  if (!invite) {
    return null;
  }

  const isLandingLookup = user === undefined;
  const hasResolvableStatus = invite.status === 'ACTIVE' || isLandingLookup;

  if (
    !hasResolvableStatus ||
    invite.organizationId === null ||
    invite.organization === null ||
    (!isLandingLookup && invite.expiresAt.getTime() <= Date.now())
  ) {
    return null;
  }

  if (user && (await isExistingOrgMember(user.id, invite.organizationId))) {
    return null;
  }

  return invite.organization.externalId;
}

export async function acceptIncomingInvite(
  user: { id: number; email: string; emailVerified: boolean },
  inviteExternalId: string,
  opts?: { authorizeOrgJoin?: InviteOrgJoinAuthorizer },
): Promise<void> {
  if (!isUuid(inviteExternalId)) {
    throw new InviteServiceError(404, 'Invitation not found');
  }

  const verifiedEmails = await getVerifiedEmailsForUser(user);

  const outcome = await prisma.$transaction(async (tx) => {
    const invite = await tx.userInvite.findUnique({
      where: { externalId: inviteExternalId },
    });

    if (
      !invite ||
      invite.status !== 'ACTIVE' ||
      invite.organizationId === null ||
      invite.expiresAt.getTime() <= Date.now()
    ) {
      return 'invalid';
    }

    if (
      invite.invitedEmail === null ||
      !verifiedEmails.has(invite.invitedEmail.toLowerCase())
    ) {
      return 'wrong-email';
    }

    if (!(await isAlreadyOrgMember(tx, invite.organizationId, user.id))) {
      await authorizeOrgJoinInTransaction(
        tx,
        invite.organizationId,
        opts?.authorizeOrgJoin,
      );
    }

    return claimAndJoinExistingActiveUser(tx, {
      invite,
      userId: user.id,
    });
  });

  invalidateModelPolicyForUser(user.id);
  if (outcome === 'wrong-email') {
    throw new InviteServiceError(
      403,
      'This invitation is for a different email address',
    );
  }
  if (outcome === 'invalid') {
    throw new InviteServiceError(404, 'Invitation not found');
  }
}

export async function declineIncomingInvite(
  user: { id: number; email: string; emailVerified: boolean },
  inviteExternalId: string,
): Promise<void> {
  if (!isUuid(inviteExternalId)) {
    throw new InviteServiceError(404, 'Invitation not found');
  }

  const verifiedEmails = await getVerifiedEmailsForUser(user);
  if (verifiedEmails.size === 0) {
    throw new InviteServiceError(404, 'Invitation not found');
  }

  const result = await prisma.userInvite.updateMany({
    where: {
      externalId: inviteExternalId,
      status: 'ACTIVE',
      expiresAt: { gt: new Date() },
      organizationId: { not: null },
      invitedEmail: { in: [...verifiedEmails], mode: 'insensitive' },
    },
    data: {
      status: 'DECLINED',
      declinedAt: new Date(),
    },
  });

  if (result.count === 0) {
    throw new InviteServiceError(404, 'Invitation not found');
  }
}
