import { z } from 'zod';
import {
  PROFILE_NAME_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
} from '@/lib/account-api-contracts';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import {
  listMemoryParticipation,
  setMemoryParticipation,
} from '@/lib/memory/participation-service';
import { setMemberProfileOverride } from '@/lib/teams/member-profile-override-service';
import { prisma } from '@/lib/prisma';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError, toolSuccessResult } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  ORGANIZATION_TARGET_RESOLVER,
  canonicalUuidSchema,
  organizationIdSchema,
} from './common';
import {
  mapOrganizationWriteError,
  memberTargetResolver,
  organizationMemberConfirmationTargets,
  resolveOrganizationMemberWriteTarget,
  resolveOrganizationWrite,
  type OrganizationWriteErrorMessages,
} from './member-write-common';

const memberUpdateChangeSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('profile'),
      name: z
        .string()
        .trim()
        .min(PROFILE_NAME_MIN_LENGTH)
        .max(PROFILE_NAME_MAX_LENGTH)
        .nullable()
        .optional(),
      image: z.literal(null).optional(),
    })
    .refine(
      (change) => change.name !== undefined || change.image !== undefined,
    ),
  z.strictObject({
    kind: z.literal('memory'),
    enabled: z.boolean(),
  }),
]);

const memberUpdateInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  memberId: canonicalUuidSchema,
  change: memberUpdateChangeSchema,
});

const memberUpdateOutputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  memberId: canonicalUuidSchema,
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('profile'),
      name: z.string(),
      image: z.string().nullable(),
    }),
    z.strictObject({ kind: z.literal('memory'), enabled: z.boolean() }),
  ]),
});

type MemberUpdateInput = z.infer<typeof memberUpdateInputSchema>;
type MemberUpdateOutput = z.infer<typeof memberUpdateOutputSchema>;

const messages: OrganizationWriteErrorMessages = {
  invalidArgument: 'The organization member update is invalid.',
  forbidden: 'A higher organization role is required to update this member.',
  notFound: 'The organization member was not found.',
  conflict:
    'The organization member could not be updated because its state changed concurrently.',
  internal: 'The organization member could not be updated.',
};

function selfTargetError() {
  return toolError(
    'invalid_argument',
    'This tool cannot change your own organization member settings.',
  );
}

async function authorizedOrganization(
  input: MemberUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  const resolved = await resolveOrganizationWrite(
    context,
    input.organizationId,
    { minRole: 'ADMIN' },
    messages,
  );
  if (!resolved.ok) return resolved;
  if (input.memberId === context.user.externalId) {
    return { ok: false as const, error: selfTargetError() };
  }

  if (input.change.kind === 'profile') {
    return resolved;
  }

  // The MCP contract applies the common organization ADMIN/Teams floor before
  // the memory-specific rollout gate, even though the browser route lets the
  // service check the memory flag first.
  let memoryEnabled: boolean;
  try {
    memoryEnabled = await isOrganizationMemoryEnabled(
      resolved.organization.externalId,
    );
  } catch {
    return {
      ok: false as const,
      error: toolError('internal_error', messages.internal),
    };
  }
  if (!memoryEnabled) {
    return {
      ok: false as const,
      error: toolError(
        'tool_disabled',
        'Organization memory is not available.',
      ),
    };
  }
  return resolved;
}

async function authorizedTarget(
  input: MemberUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  const organization = await authorizedOrganization(input, context);
  if (!organization.ok) return organization;
  const target = await resolveOrganizationMemberWriteTarget(
    context,
    organization.organization,
    input.memberId,
  );
  return { ok: true as const, organization: organization.organization, target };
}

async function prepareMemberUpdate(
  input: MemberUpdateInput,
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

/** Changes another member's organization-scoped profile or memory state. */
export const orgMemberUpdate = defineTool({
  name: 'org_member_update',
  server: 'account',
  title: "Change a member's details",
  description:
    'Changes another organization member’s organization-specific display name, clears their avatar override, or updates memory participation. Profile and memory changes are separate actions.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'membership',
    action: 'Change an organization member’s settings',
    effects: [
      'Changes the selected member’s organization-specific profile or memory participation.',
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
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-member-update.test.ts',
    testCase:
      'matches the member profile and memory PATCH routes for discriminated updates',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: memberUpdateInputSchema,
  output: memberUpdateOutputSchema,
  prepare: prepareMemberUpdate,
  reconcile: async (input, context) => {
    try {
      const organization = await authorizedOrganization(input, context);
      if (!organization.ok) return null;

      if (input.change.kind === 'profile') {
        // The effective profile falls back to global values, so only the stored override columns prove a clear.
        const stored = await prisma.organizationUser.findFirst({
          where: {
            organizationId: organization.organization.id,
            user: { externalId: input.memberId },
          },
          select: {
            nameOverride: true,
            imageOverride: true,
            user: { select: { name: true, image: true } },
          },
        });
        if (
          stored === null ||
          (input.change.name !== undefined &&
            stored.nameOverride !== input.change.name) ||
          (input.change.image !== undefined &&
            stored.imageOverride !== input.change.image)
        ) {
          return null;
        }

        const output = memberUpdateOutputSchema.safeParse({
          organizationId: organization.organization.externalId,
          memberId: input.memberId,
          change: {
            kind: 'profile',
            name: stored.nameOverride ?? stored.user.name,
            image: stored.imageOverride ?? stored.user.image ?? null,
          },
        });
        if (!output.success) return null;
        return toolSuccessResult(
          output.data,
          'The organization member’s profile was updated.',
        );
      }

      const participation = await listMemoryParticipation(
        { id: context.user.id },
        organization.organization.externalId,
      );
      const member = participation.members.find(
        (candidate) => candidate.userId === input.memberId,
      );
      if (
        member === undefined ||
        member.memoryEnabled !== input.change.enabled
      ) {
        return null;
      }

      const output = memberUpdateOutputSchema.safeParse({
        organizationId: organization.organization.externalId,
        memberId: input.memberId,
        change: { kind: 'memory', enabled: member.memoryEnabled },
      });
      if (!output.success) return null;
      return toolSuccessResult(
        output.data,
        'The organization member’s memory participation was updated.',
      );
    } catch {
      return null;
    }
  },
  run: async (
    input: MemberUpdateInput,
    context,
  ): Promise<ToolServiceOutcome<MemberUpdateOutput>> => {
    let resolved;
    try {
      resolved = await authorizedTarget(input, context);
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
    if (!resolved.ok) return resolved;

    try {
      if (input.change.kind === 'profile') {
        const profileData = {
          ...(input.change.name !== undefined
            ? { name: input.change.name }
            : {}),
          ...(input.change.image !== undefined
            ? { image: input.change.image }
            : {}),
        };
        const profile = await setMemberProfileOverride({
          viewer: { id: context.user.id },
          orgId: resolved.organization.externalId,
          userId: resolved.target.externalId,
          data: profileData,
        });
        return {
          ok: true,
          output: {
            organizationId: resolved.organization.externalId,
            memberId: resolved.target.externalId,
            change: {
              kind: 'profile',
              name: profile.name,
              image: profile.image,
            },
          },
          text: 'The organization member’s profile was updated.',
        };
      }

      const participation = await setMemoryParticipation(
        { id: context.user.id },
        resolved.organization.externalId,
        resolved.target.externalId,
        { enabled: input.change.enabled },
      );
      return {
        ok: true,
        output: {
          organizationId: resolved.organization.externalId,
          memberId: resolved.target.externalId,
          change: { kind: 'memory', enabled: participation.memoryEnabled },
        },
        text: 'The organization member’s memory participation was updated.',
      };
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
  },
});
