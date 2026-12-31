import type { NextRequest } from 'next/server';
import {
  SendOrganizationInviteRequestSchema,
  type OrganizationInviteResult,
  type OrganizationInviteStatus,
} from '@canopy/protocol/organizations';
import { prisma } from '@/lib/prisma';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { getRequestLog } from '@/lib/observability/request-context';
import {
  completeInviteEmailPublication,
  createInviteDetailed,
  restoreInviteResendReservation,
  type CreateInviteOptions,
  type InviteListItem,
  type CreateInviteInput,
} from '@/lib/invite-service';
import { requireMembership } from '@/lib/teams/team-service';
import {
  resolveInviteEmailDeliveryOrigin,
  sendInviteEmail,
} from './invite-email';
type PublicInviteListItem = Omit<InviteListItem, 'invitedUserExists'>;

export function toPublicInvite(invite: InviteListItem): PublicInviteListItem {
  return {
    id: invite.id,
    code: invite.code,
    status: invite.status,
    organizationId: invite.organizationId,
    organizationName: invite.organizationName,
    organizationTeamName: invite.organizationTeamName,
    role: invite.role,
    invitedEmail: invite.invitedEmail,
    seatPaymentState: invite.seatPaymentState,
    redeemedByName: invite.redeemedByName,
    redeemedByEmail: invite.redeemedByEmail,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    redeemedAt: invite.redeemedAt,
    revokedAt: invite.revokedAt,
    declinedAt: invite.declinedAt,
  };
}

export interface SendOrganizationInviteOutcome {
  invite: PublicInviteListItem;
  emailQueued: boolean | undefined;
  emailSuppressed: boolean | undefined;
  emailDeferred: boolean | undefined;
  delivery: OrganizationInviteResult['status'];
}

export interface SendOrganizationInviteOptions {
  request: NextRequest;
  externalId?: string;
  onCommit?: CreateInviteOptions['onCommit'];
}

export async function readOrganizationInviteStatus(
  user: { id: number },
  organizationId: string,
  email: string,
): Promise<OrganizationInviteStatus> {
  const request = SendOrganizationInviteRequestSchema.safeParse({ email });
  if (!request.success)
    throw new TeamServiceError(400, 'Invalid invitation request', {
      code: 'invalid_request',
    });
  const membership = await requireMembership(user.id, organizationId);
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN')
    throw new TeamServiceError(403, 'Only team managers can invite members', {
      code: 'forbidden',
    });
  const invite = await prisma.userInvite.findFirst({
    where: {
      createdByUserId: user.id,
      organization: { externalId: organizationId, deletedAt: null },
      invitedEmail: request.data.email.toLowerCase(),
      status: { in: ['ACTIVE', 'REDEEMED', 'REVOKED', 'DECLINED'] },
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      externalId: true,
      status: true,
      emailQueuedAt: true,
      seatEmailDeliveryStatus: true,
    },
  });
  if (!invite) return { status: 'not-found' };
  if (invite.status === 'REVOKED' || invite.status === 'DECLINED')
    throw new TeamServiceError(
      409,
      'The invitation is no longer active. Retry the invite.',
      {
        code: 'invite_refused',
      },
    );
  return {
    inviteId: invite.externalId,
    status:
      invite.emailQueuedAt !== null ||
      invite.seatEmailDeliveryStatus === 'QUEUED'
        ? 'sent'
        : invite.seatEmailDeliveryStatus === null
          ? 'email-suppressed'
          : 'pending',
  };
}

export async function sendOrganizationInvite(
  user: { id: number; name: string },
  createInviteInput: CreateInviteInput,
  options: SendOrganizationInviteOptions,
): Promise<SendOrganizationInviteOutcome> {
  const { request } = options;
  const organizationId = createInviteInput.organizationId ?? undefined;
  const emailDeliveryOrigin =
    organizationId === undefined
      ? null
      : resolveInviteEmailDeliveryOrigin(request);

  if (organizationId !== undefined) {
    await requireMembership(user.id, organizationId);
  }
  const creation = await (organizationId === undefined
    ? createInviteDetailed(user, createInviteInput)
    : createInviteDetailed(user, createInviteInput, {
        emailDeliveryOrigin,
        ...(options.externalId === undefined
          ? {}
          : { externalId: options.externalId }),
        ...(options.onCommit === undefined
          ? {}
          : { onCommit: options.onCommit }),
      }));
  const { invite, created, emailSendAllowed, resendReservation } = creation;
  const emailDeliveryAllowed = emailSendAllowed;
  let emailQueued = organizationId === undefined ? undefined : false;
  const emailSuppressed =
    organizationId === undefined ? undefined : !emailSendAllowed;
  const emailDeferred = organizationId === undefined ? undefined : false;
  if (
    organizationId !== undefined &&
    emailDeliveryAllowed &&
    typeof invite.invitedEmail === 'string'
  ) {
    try {
      if (!created) {
        getRequestLog().info('invite_email_resend', {
          count: 1,
          inviteId: invite.id,
          organizationId,
          userId: user.id,
        });
      }
      emailQueued = await sendInviteEmail({
        request,
        kind: 'organization-member',
        inviteCode: invite.code,
        invitedEmail: invite.invitedEmail,
        senderName: user.name,
        organizationName: invite.organizationName,
        groupName: invite.organizationTeamName,
        role: invite.role?.toLowerCase() ?? null,
        planName: null,
        personalMessage: null,
        expiresAt: invite.expiresAt,
      });
    } catch (error) {
      getRequestLog().warn('invite_email_send_failed', {
        inviteId: invite.id,
        organizationId,
        userId: user.id,
        error,
      });
    }
  } else if (organizationId !== undefined && !emailSendAllowed) {
    getRequestLog().info('invite_email_resend_suppressed', {
      count: 1,
      inviteId: invite.id,
      organizationId,
      userId: user.id,
    });
  }
  if (
    organizationId !== undefined &&
    emailDeliveryAllowed &&
    emailQueued &&
    resendReservation !== null
  ) {
    try {
      const recorded = await completeInviteEmailPublication(
        { id: user.id },
        resendReservation,
      );
      if (!recorded) {
        getRequestLog().info('invite_email_publication_claim_changed', {
          inviteId: invite.id,
          organizationId,
          userId: user.id,
        });
      }
    } catch (error) {
      getRequestLog().warn('invite_email_publication_record_failed', {
        inviteId: invite.id,
        organizationId,
        userId: user.id,
        error,
      });
    }
  }
  if (
    organizationId !== undefined &&
    emailDeliveryAllowed &&
    !emailQueued &&
    resendReservation !== null
  ) {
    try {
      const restored = await restoreInviteResendReservation(
        { id: user.id },
        resendReservation,
      );
      if (!restored) {
        getRequestLog().info('invite_email_reservation_changed', {
          inviteId: invite.id,
          organizationId,
          userId: user.id,
        });
      }
    } catch (error) {
      getRequestLog().warn('invite_email_reservation_restore_failed', {
        inviteId: invite.id,
        organizationId,
        userId: user.id,
        error,
      });
    }
  }
  return {
    invite: toPublicInvite(invite),
    emailQueued,
    emailSuppressed,
    emailDeferred,
    delivery: emailQueued ? (created ? 'sent' : 'resent') : 'email-suppressed',
  };
}
