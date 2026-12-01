import { z } from 'zod';
import { revokeOrganizationInvite } from '@/lib/invite-service';
import { safeDisplayName } from '../../display-name';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError, toolSuccessResult } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  ORGANIZATION_TARGET_RESOLVER,
  organizationConfirmationTarget,
  organizationIdSchema,
  resolveOrgWrite,
} from './common';
import {
  ORGANIZATION_INVITATION_TARGET_RESOLVER,
  organizationInvitationRevokeOutputSchema,
  organizationInvitationServiceError,
  readOrganizationInvitation,
  type OrganizationInvitationRevokeOutput,
} from './invitation-write-common';

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  invitationId: organizationIdSchema,
});

type OrgInvitationRevokeInput = z.infer<typeof inputSchema>;

async function resolveInvitation(
  input: OrgInvitationRevokeInput,
  context: ServerAuthorizedToolContext,
) {
  try {
    const organization = await resolveOrgWrite(context, input.organizationId, {
      minRole: 'ADMIN',
    });
    if (!organization.ok) return organization;
    const invite = await readOrganizationInvitation(
      organization.organization.externalId,
      input.invitationId,
      organization.organization.role === 'OWNER'
        ? {}
        : { createdByUserId: context.user.id },
    );
    if (invite === null) {
      return {
        ok: false as const,
        error: toolError(
          'not_found',
          'The organization invitation was not found.',
        ),
      };
    }
    return {
      ok: true as const,
      organization: organization.organization,
      invite,
    };
  } catch {
    return {
      ok: false as const,
      error: toolError(
        'internal_error',
        'The organization invitation could not be loaded.',
      ),
    };
  }
}

async function prepare(
  input: OrgInvitationRevokeInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveInvitation(input, context);
  if (!resolved.ok) return resolved;
  const orgTarget = organizationConfirmationTarget(resolved.organization);
  const emailTarget = safeDisplayName(resolved.invite.email);
  return {
    ok: true,
    resolvedTargets: [
      orgTarget,
      {
        resourceKind: 'organization invitation',
        displayName: emailTarget.length > 0 ? emailTarget : 'this invitation',
      },
    ],
  };
}

/** Revokes an open invitation from an explicitly selected organization. */
export const orgInvitationRevoke = defineTool<
  OrgInvitationRevokeInput,
  OrganizationInvitationRevokeOutput
>({
  name: 'org_invitation_revoke',
  server: 'account',
  title: 'Revoke an invitation',
  description:
    'Revokes an open invitation in an explicitly selected organization. Owners can revoke any creator’s invitation; Admins can revoke only their own.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'new',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'membership',
    action: 'Revoke {organization invitation} from {organization}',
    effects: ['Invalidates the selected open organization invitation.'],
    targetResolvers: [
      ORGANIZATION_TARGET_RESOLVER,
      ORGANIZATION_INVITATION_TARGET_RESOLVER,
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-invitation-revoke.test.ts',
    testCase:
      'revokes the same open invitation through the account route and organization tool',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: inputSchema,
  output: organizationInvitationRevokeOutputSchema,
  prepare,
  reconcile: async (
    input: OrgInvitationRevokeInput,
    context: ServerAuthorizedToolContext,
  ) => {
    try {
      const resolved = await resolveInvitation(input, context);
      if (!resolved.ok || resolved.invite.status !== 'REVOKED') return null;

      const output = organizationInvitationRevokeOutputSchema.safeParse({
        invitationId: resolved.invite.invitationId,
        status: resolved.invite.status,
      });
      if (!output.success) return null;
      return toolSuccessResult(
        output.data,
        'Revoked the organization invitation.',
      );
    } catch {
      return null;
    }
  },
  run: async (
    input: OrgInvitationRevokeInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<OrganizationInvitationRevokeOutput>> => {
    const resolved = await resolveInvitation(input, context);
    if (!resolved.ok) return resolved;
    try {
      const result = await revokeOrganizationInvite(
        { id: context.user.id },
        resolved.organization.externalId,
        input.invitationId,
      );
      return {
        ok: true,
        output: {
          invitationId: result.externalId,
          status: result.status,
        },
        text: 'Revoked the organization invitation.',
      };
    } catch (error) {
      return { ok: false, error: organizationInvitationServiceError(error) };
    }
  },
});
