import { scheduleFormerMemberCloudProjectArchive } from '@/lib/cloud/cloud-former-member-archive';
import { getOrganizationDetail, removeMember } from '@/lib/teams/team-service';
import { canRemoveMember } from '@/lib/teams/team-permissions';
import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  toolError,
  toolSuccessResult,
  type McpToolResult,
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
  type ResolvedOrganization,
} from './common';
import {
  mapOrganizationWriteError,
  memberTargetResolver,
  organizationMemberConfirmationTargets,
  resolveOrganizationDestructive,
  resolveOrganizationMemberWriteTarget,
  type OrganizationMemberWriteTarget,
  type OrganizationWriteErrorMessages,
} from './member-write-common';

const memberRemovalInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  memberId: canonicalUuidSchema,
});

const memberRemovalOutputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  memberId: canonicalUuidSchema,
  removed: z.literal(true),
});

type MemberRemovalInput = z.infer<typeof memberRemovalInputSchema>;
type MemberRemovalOutput = z.infer<typeof memberRemovalOutputSchema>;

type MemberRemovalTarget = {
  organization: ResolvedOrganization;
  member: OrganizationMemberWriteTarget;
};

type MemberRemovalResolution =
  | { ok: true; target: MemberRemovalTarget }
  | { ok: false; error: ToolError };

const messages: OrganizationWriteErrorMessages = {
  invalidArgument: 'The organization member arguments are invalid.',
  forbidden: 'A higher organization role is required to remove this member.',
  notFound: 'The organization member was not found.',
  conflict: 'The organization member changed before removal completed.',
  internal: 'The organization member could not be removed.',
};

async function resolveMemberRemovalTarget(
  input: MemberRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<MemberRemovalResolution> {
  const resolved = await resolveOrganizationDestructive(
    context,
    input.organizationId,
    { minRole: 'ADMIN' },
    messages,
  );
  if (!resolved.ok) return resolved;

  try {
    const member = await resolveOrganizationMemberWriteTarget(
      context,
      resolved.organization,
      input.memberId,
    );
    if (member.role === 'OWNER') {
      return {
        ok: false,
        error: toolError(
          'role_required',
          'An organization owner cannot be removed.',
        ),
      };
    }
    if (!canRemoveMember(resolved.organization.role, member.role)) {
      return {
        ok: false,
        error: toolError('role_required', messages.forbidden),
      };
    }
    return {
      ok: true,
      target: { organization: resolved.organization, member },
    };
  } catch (error) {
    return {
      ok: false,
      error: mapOrganizationWriteError(error, messages),
    };
  }
}

async function resolveMemberRemovalOrganization(
  input: MemberRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<Awaited<ReturnType<typeof resolveOrganizationDestructive>>> {
  return resolveOrganizationDestructive(
    context,
    input.organizationId,
    { minRole: 'ADMIN' },
    messages,
  );
}

async function prepareMemberRemoval(
  input: MemberRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveMemberRemovalTarget(input, context);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: organizationMemberConfirmationTargets(
      resolved.target.organization,
      resolved.target.member,
    ),
  };
}

async function authorizeMemberRemovalCollection(
  input: MemberRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  const resolved = await resolveMemberRemovalOrganization(input, context);
  return resolved.ok ? { ok: true } : resolved;
}

async function reconcileMemberRemoval(
  input: MemberRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  try {
    const resolved = await resolveMemberRemovalOrganization(input, context);
    if (!resolved.ok) return null;

    const detail = await getOrganizationDetail(
      { id: context.user.id },
      resolved.organization.externalId,
    );
    if (detail.members.some((member) => member.id === input.memberId)) {
      return null;
    }

    const output = memberRemovalOutputSchema.safeParse({
      organizationId: resolved.organization.externalId,
      memberId: input.memberId,
      removed: true,
    });
    if (!output.success) return null;
    return toolSuccessResult(
      output.data,
      'The organization member was removed.',
    );
  } catch {
    return null;
  }
}

async function runMemberRemoval(
  input: MemberRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<MemberRemovalOutput>> {
  const resolved = await resolveMemberRemovalTarget(input, context);
  if (!resolved.ok) return resolved;

  try {
    await removeMember(
      { id: context.user.id },
      resolved.target.organization.externalId,
      resolved.target.member.externalId,
      // As the browser route: archive the former member's cloud projects.
      {
        refuseOwner: true,
        onMemberRemoved: scheduleFormerMemberCloudProjectArchive,
      },
    );
    return {
      ok: true,
      output: {
        organizationId: resolved.target.organization.externalId,
        memberId: resolved.target.member.externalId,
        removed: true,
      },
      text: 'The organization member was removed.',
    };
  } catch (error) {
    return { ok: false, error: mapOrganizationWriteError(error, messages) };
  }
}

/** Removes a lower-ranked organization member after destructive confirmation. */
export const orgMemberRemove = defineTool({
  name: 'org_member_remove',
  server: 'account',
  title: 'Remove a member',
  description:
    'Removes a member from an explicitly selected organization. Admins may remove members; owners may also remove admins. Owners cannot be removed.',
  group: 'org',
  access: 'destructive',
  requiredScope: 'org:destructive',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  requiresUserInteraction: true,
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'destructive',
    action: 'Remove {member} from {organization}',
    effects: [
      'Removes the member from the organization and its teams.',
      'Archives the member’s active private projects and cancels their pending project operations.',
    ],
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
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-member-remove.test.ts',
    testCase:
      'matches the browser member-removal DELETE route and refuses owner targets',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: memberRemovalInputSchema,
  output: memberRemovalOutputSchema,
  prepare: prepareMemberRemoval,
  authorizeCollection: authorizeMemberRemovalCollection,
  reconcile: reconcileMemberRemoval,
  run: runMemberRemoval,
});
