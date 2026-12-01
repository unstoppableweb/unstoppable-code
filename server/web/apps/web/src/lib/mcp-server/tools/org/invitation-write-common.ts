import { NextRequest } from 'next/server';
import { z } from 'zod';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isInviteLinksEnabledForBrowserUser } from '@/lib/feature-flags/invites';
import {
  InviteServiceError,
  toInviteDisplayStatus,
  type InviteDisplayStatus,
  type InviteListItem,
} from '@/lib/invite-service';
import { prisma } from '@/lib/prisma';
import { getRequestOrigin } from '@/lib/request-origin';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import type { OrganizationRole } from '@/lib/teams/types';
import { toolError, type ToolError } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ServerTargetResolver,
} from '../../types';
import { canonicalUuidSchema } from './common';

export const organizationInviteRoleSchema = z.enum(['member', 'admin']);

export const ORGANIZATION_INVITATION_TARGET_RESOLVER = {
  argument: 'invitationId',
  resourceKind: 'organization invitation',
  resolution: 'server_authoritative',
} as const satisfies ServerTargetResolver;

export const organizationInvitationStatusSchema = z.enum([
  'ACTIVE',
  'REDEEMED',
  'REVOKED',
  'DECLINED',
  'EXPIRED',
]);

export const organizationInvitationCreateOutputSchema = z.strictObject({
  invitationId: canonicalUuidSchema,
  email: z.string().email(),
  role: organizationInviteRoleSchema,
  status: organizationInvitationStatusSchema,
  expiresAt: z.string().datetime(),
});

export type OrganizationInvitationCreateOutput = z.infer<
  typeof organizationInvitationCreateOutputSchema
>;

export const organizationInvitationRevokeOutputSchema = z.strictObject({
  invitationId: canonicalUuidSchema,
  status: z.literal('REVOKED'),
});

export type OrganizationInvitationRevokeOutput = z.infer<
  typeof organizationInvitationRevokeOutputSchema
>;

export type OrganizationInvitationActor = {
  user: { id: number; name: string };
  request: NextRequest;
};

export type OrganizationInvitationActorResult =
  | { ok: true; actor: OrganizationInvitationActor }
  | { ok: false; error: ToolError };

/** Loads only server identity, feature state, and trusted origin. */
export async function loadOrganizationInvitationActor(
  context: ServerAuthorizedToolContext,
): Promise<OrganizationInvitationActorResult> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: context.user.id },
      select: { externalId: true, email: true, name: true, role: true },
    });
    if (user === null || user.externalId !== context.user.externalId) {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The organization invitation could not be completed.',
        ),
      };
    }

    const flagUser: BrowserFeatureFlagUser = {
      externalId: user.externalId,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    if (!(await isInviteLinksEnabledForBrowserUser(flagUser))) {
      return {
        ok: false,
        error: toolError(
          'tool_disabled',
          'Organization invitations are not available for this account.',
        ),
      };
    }

    const origin = await getRequestOrigin();
    const originProtocol = origin.protocol.replace(/:$/, '');
    const request = new NextRequest(new URL('/api/account/invites', origin), {
      headers: {
        host: origin.host,
        'x-forwarded-host': origin.host,
        'x-forwarded-proto': originProtocol,
      },
    });
    return {
      ok: true,
      actor: {
        user: { id: context.user.id, name: user.name ?? '' },
        request,
      },
    };
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization invitation could not be completed.',
      ),
    };
  }
}

/** Allowlist safe invite fields; invite codes and links never leave the service. */
export function organizationInvitationCreateOutput(
  invite: Pick<
    InviteListItem,
    'id' | 'invitedEmail' | 'role' | 'status' | 'expiresAt'
  >,
): OrganizationInvitationCreateOutput | null {
  const role = organizationInviteRoleWire(invite.role);
  if (invite.invitedEmail === null || role === null) return null;
  return {
    invitationId: invite.id,
    email: invite.invitedEmail,
    role,
    status: invite.status,
    expiresAt: invite.expiresAt,
  };
}

export function organizationInviteRoleWire(
  role: OrganizationRole | null,
): 'member' | 'admin' | null {
  if (role === 'MEMBER') return 'member';
  if (role === 'ADMIN') return 'admin';
  return null;
}

/** Reads a settled receipt only inside the explicitly authorized organization. */
export async function readOrganizationInvitation(
  organizationExternalId: string,
  invitationExternalId: string,
  options: { createdByUserId?: number } = {},
): Promise<OrganizationInvitationCreateOutput | null> {
  const invite = await prisma.userInvite.findFirst({
    where: {
      externalId: invitationExternalId,
      ...(options.createdByUserId === undefined
        ? {}
        : { createdByUserId: options.createdByUserId }),
      organization: {
        externalId: organizationExternalId,
        personalOwnerUserId: null,
        deletedAt: null,
      },
    },
    select: {
      externalId: true,
      invitedEmail: true,
      role: true,
      status: true,
      expiresAt: true,
    },
  });
  if (invite === null || invite.invitedEmail === null) return null;
  const role = organizationInviteRoleWire(invite.role);
  if (role === null) return null;
  const status: InviteDisplayStatus = toInviteDisplayStatus(
    invite.status,
    invite.expiresAt,
    new Date(),
  );
  const output = organizationInvitationCreateOutputSchema.safeParse({
    invitationId: invite.externalId,
    email: invite.invitedEmail,
    role,
    status,
    expiresAt: invite.expiresAt.toISOString(),
  });
  return output.success ? output.data : null;
}

export function organizationInvitationServiceError(error: unknown): ToolError {
  if (error instanceof InviteServiceError) {
    if (error.status === 400)
      return toolError(
        'invalid_argument',
        'The invitation arguments are invalid.',
      );
    if (error.status === 403)
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    if (error.status === 404)
      return toolError(
        'not_found',
        'The organization invitation was not found.',
      );
    if (error.status === 409)
      return toolError(
        'conflict',
        'The organization invitation could not be created.',
      );
    if (error.status === 429)
      return toolError(
        'email_rate_limited',
        'Too many invitations were sent. Try again later.',
      );
  }
  if (error instanceof TeamServiceError) {
    if (error.status === 400)
      return toolError(
        'invalid_argument',
        'The invitation arguments are invalid.',
      );
    if (error.status === 403)
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    if (error.status === 404)
      return toolError(
        'not_found',
        'The organization invitation was not found.',
      );
    if (error.status === 409)
      return toolError(
        'conflict',
        'The organization invitation could not be changed.',
      );
  }
  return toolError(
    'internal_error',
    'The organization invitation could not be completed.',
  );
}
