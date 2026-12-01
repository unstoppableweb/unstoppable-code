import { changeMemberRole } from '@/lib/teams/team-service';
import { canAssignRole } from '@/lib/teams/team-permissions';
import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  toolError,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  ORGANIZATION_TARGET_RESOLVER,
  canonicalUuidSchema,
  organizationIdSchema,
  resolveOrgWrite,
  organizationRoleWire,
  organizationRoleWireSchema,
  type ResolvedOrganization,
} from './common';
import {
  mapOrganizationWriteError,
  memberTargetResolver,
  organizationMemberConfirmationTargets,
  organizationRoleFromWire,
  resolveOrganizationMemberWriteTarget,
} from './member-write-common';
import type {
  OrganizationMemberWriteTarget,
  OrganizationWriteErrorMessages,
} from './member-write-common';

const memberRoleSetInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  memberId: canonicalUuidSchema,
  role: z.enum(['member', 'admin']),
});

const memberRoleSetOutputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  memberId: canonicalUuidSchema,
  role: organizationRoleWireSchema,
});

type MemberRoleSetInput = z.infer<typeof memberRoleSetInputSchema>;
type MemberRoleSetOutput = z.infer<typeof memberRoleSetOutputSchema>;

const messages: OrganizationWriteErrorMessages = {
  invalidArgument: 'The member role is invalid.',
  forbidden: 'You do not have permission to change this member’s role.',
  notFound: 'The organization member was not found.',
  conflict: 'The member role changed before this update could be applied.',
  internal: 'The organization member role could not be changed.',
};

async function authorizedTarget(
  input: MemberRoleSetInput,
  context: ServerAuthorizedToolContext,
): Promise<
  | {
      ok: true;
      organization: ResolvedOrganization;
      target: OrganizationMemberWriteTarget;
    }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveOrgWrite(context, input.organizationId, {
    minRole: 'ADMIN',
  });
  if (!resolved.ok) return resolved;
  const target = await resolveOrganizationMemberWriteTarget(
    context,
    resolved.organization,
    input.memberId,
  );
  if (target.role === 'OWNER') {
    return {
      ok: false,
      error: toolError(
        'role_required',
        'An owner’s role cannot be changed by this tool.',
      ),
    };
  }
  if (
    resolved.organization.role === 'ADMIN' &&
    target.externalId === context.user.externalId
  ) {
    return {
      ok: false,
      error: toolError('role_required', 'You cannot change your own role.'),
    };
  }
  if (
    !canAssignRole(
      resolved.organization.role,
      target.role,
      organizationRoleFromWire(input.role),
    )
  ) {
    return { ok: false, error: toolError('role_required', messages.forbidden) };
  }
  return { ok: true, organization: resolved.organization, target };
}

async function prepareMemberRoleSet(
  input: MemberRoleSetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  try {
    const resolved = await authorizedTarget(input, context);
    if (!resolved.ok) return resolved;
    return {
      ok: true,
      resolvedTargets: organizationMemberConfirmationTargets(
        resolved.organization,
        resolved.target,
      ),
    };
  } catch (error) {
    return {
      ok: false,
      error: mapOrganizationWriteError(error, messages),
    };
  }
}

/** Changes an existing member between member and admin, never owner. */
export const orgMemberRoleSet = defineTool({
  name: 'org_member_role_set',
  server: 'account',
  title: "Change a member's role",
  description:
    'Moves a non-owner organization member between member and admin. It never creates or changes an owner role.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'membership',
    action: "Change a member's role",
    effects: ['Changes the selected member between member and admin.'],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER, memberTargetResolver],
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-member-role-set.test.ts',
    testCase:
      'matches the member role PATCH route while refusing owner targets',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: memberRoleSetInputSchema,
  output: memberRoleSetOutputSchema,
  prepare: prepareMemberRoleSet,
  reconcile: async (input, context) => {
    try {
      const resolved = await authorizedTarget(input, context);
      if (
        !resolved.ok ||
        organizationRoleWire(resolved.target.role) !== input.role
      ) {
        return null;
      }

      const output = memberRoleSetOutputSchema.safeParse({
        organizationId: resolved.organization.externalId,
        memberId: resolved.target.externalId,
        role: organizationRoleWire(resolved.target.role),
      });
      if (!output.success) return null;
      return toolSuccessResult(
        output.data,
        'The organization member’s role was updated.',
      );
    } catch {
      return null;
    }
  },
  run: async (
    input: MemberRoleSetInput,
    context,
  ): Promise<ToolServiceOutcome<MemberRoleSetOutput>> => {
    let resolved;
    try {
      resolved = await authorizedTarget(input, context);
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
    if (!resolved.ok) return resolved;

    try {
      await changeMemberRole(
        { id: context.user.id },
        resolved.organization.externalId,
        resolved.target.externalId,
        { role: organizationRoleFromWire(input.role) },
        { refuseOwner: true },
      );
      return {
        ok: true,
        output: {
          organizationId: resolved.organization.externalId,
          memberId: resolved.target.externalId,
          role: organizationRoleWire(organizationRoleFromWire(input.role)),
        },
        text: 'The organization member’s role was updated.',
      };
    } catch (error) {
      return {
        ok: false,
        error: mapOrganizationWriteError(error, messages),
      };
    }
  },
});
