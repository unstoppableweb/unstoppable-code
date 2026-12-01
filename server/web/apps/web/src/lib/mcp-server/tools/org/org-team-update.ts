import { z } from 'zod';
import { renameSubTeam } from '@/lib/teams/team-service';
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
  teamNameSchema,
} from './team-write-common';

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  teamId: canonicalUuidSchema,
  name: teamNameSchema,
});

type UpdateInput = z.infer<typeof inputSchema>;

async function prepareUpdate(
  input: UpdateInput,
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

/** Renames an existing team without exposing other organization fields. */
export const orgTeamUpdate = defineTool({
  name: 'org_team_update',
  server: 'account',
  title: 'Rename a team',
  description:
    'Renames a team identified by its external ID within an explicitly selected organization. Requires organization OWNER or ADMIN access and the Teams capability.',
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
    action: 'Rename {team} in {organization}',
    effects: ['Changes the name of the selected organization team.'],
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-team-update.test.ts',
    testCase:
      'matches the browser team-rename route service arguments and projects the renamed team',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: inputSchema,
  output: organizationTeamOutputSchema,
  prepare: prepareUpdate,
  reconcile: async (
    input: UpdateInput,
    context: ServerAuthorizedToolContext,
  ) => {
    try {
      const resolved = await resolveOrgWrite(context, input.organizationId, {
        minRole: 'ADMIN',
      });
      if (!resolved.ok) return null;

      const lookup = await readOrganizationTeam(
        resolved.organization,
        input.teamId,
      );
      if (!lookup.ok || lookup.team.name !== input.name.trim()) return null;

      const output = organizationTeamOutputSchema.safeParse(lookup.team);
      if (!output.success) return null;
      return toolSuccessResult(output.data, 'The team was renamed.');
    } catch {
      return null;
    }
  },
  run: async (input: UpdateInput, context: ServerAuthorizedToolContext) => {
    const resolved = await resolveTeamWriteTarget(context, input);
    if (!resolved.ok) return resolved;
    try {
      await renameSubTeam(
        { id: context.user.id },
        resolved.target.organization.externalId,
        resolved.target.team.teamId,
        { name: input.name },
      );
      const lookup = await readOrganizationTeam(
        resolved.target.organization,
        resolved.target.team.teamId,
      );
      if (!lookup.ok) return lookup;
      return {
        ok: true,
        output: lookup.team,
        text: 'The team was renamed.',
      };
    } catch (error) {
      return {
        ok: false,
        error: mapTeamWriteError(error, { duplicateName: true }),
      };
    }
  },
});
