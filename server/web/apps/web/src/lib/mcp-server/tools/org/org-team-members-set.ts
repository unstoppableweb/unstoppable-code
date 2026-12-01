import { z } from 'zod';
import {
  getOrganizationDetail,
  setSubTeamMembership,
} from '@/lib/teams/team-service';
import { defineTool } from '../../define-tool';
import { toolSuccessResult } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  organizationIdSchema,
  canonicalUuidSchema,
  resolveOrgWrite,
} from './common';
import {
  mapTeamWriteError,
  organizationTeamConfirmationTargets,
  organizationTeamTargetResolvers,
  organizationTeamOutputSchema,
  readOrganizationTeam,
  resolveTeamWriteTarget,
} from './team-write-common';

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  teamId: canonicalUuidSchema,
  memberUserIds: z.array(canonicalUuidSchema),
});

type MembersSetInput = z.infer<typeof inputSchema>;

async function prepareMembersSet(
  input: MembersSetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveTeamWriteTarget(context, input);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: organizationTeamConfirmationTargets(
      resolved.target.organization,
      resolved.target.team,
    ),
  };
}

/** Replaces a team membership set; the service gates additions transactionally. */
export const orgTeamMembersSet = defineTool({
  name: 'org_team_members_set',
  server: 'account',
  title: "Change a team's members",
  description:
    'Replaces the complete member list for a team with current members of the explicitly selected organization. Removing members remains available while the Teams capability is lapsed; additions require Teams.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'membership',
    action: 'Change the members of {team} in {organization}',
    effects: [
      'Replaces the team’s complete member list with the specified organization members.',
    ],
    targetResolvers: organizationTeamTargetResolvers,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-team-members-set.test.ts',
    testCase:
      'matches the browser team-members route service arguments and projects the replacement set',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: inputSchema,
  output: organizationTeamOutputSchema,
  prepare: prepareMembersSet,
  reconcile: async (
    input: MembersSetInput,
    context: ServerAuthorizedToolContext,
  ) => {
    try {
      const resolved = await resolveOrgWrite(context, input.organizationId, {
        minRole: 'ADMIN',
      });
      if (!resolved.ok) return null;

      const detail = await getOrganizationDetail(
        { id: context.user.id },
        resolved.organization.externalId,
      );
      const team = detail.subTeams.find(
        (candidate) => candidate.id === input.teamId,
      );
      if (team === undefined) return null;

      const currentMemberIds = new Set(
        detail.members
          .filter((member) => member.subTeamIds.includes(input.teamId))
          .map((member) => member.id),
      );
      const requestedMemberIds = new Set(input.memberUserIds);
      if (
        currentMemberIds.size !== requestedMemberIds.size ||
        [...currentMemberIds].some(
          (memberId) => !requestedMemberIds.has(memberId),
        )
      ) {
        return null;
      }

      const output = organizationTeamOutputSchema.safeParse({
        teamId: team.id,
        name: team.name,
        memberCount: team.memberCount,
      });
      if (!output.success) return null;
      return toolSuccessResult(output.data, 'The team membership was updated.');
    } catch {
      return null;
    }
  },
  run: async (input: MembersSetInput, context: ServerAuthorizedToolContext) => {
    const resolved = await resolveTeamWriteTarget(context, input);
    if (!resolved.ok) return resolved;
    try {
      await setSubTeamMembership(
        { id: context.user.id },
        resolved.target.organization.externalId,
        resolved.target.team.teamId,
        input.memberUserIds,
      );
      const lookup = await readOrganizationTeam(
        resolved.target.organization,
        resolved.target.team.teamId,
      );
      if (!lookup.ok) return lookup;
      return {
        ok: true,
        output: lookup.team,
        text: 'The team membership was updated.',
      };
    } catch (error) {
      return { ok: false, error: mapTeamWriteError(error) };
    }
  },
});
