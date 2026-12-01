import { deleteSubTeam } from '@/lib/teams/team-service';
import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { canonicalUuidSchema, organizationIdSchema } from './common';
import {
  mapTeamWriteError,
  organizationTeamExists,
  organizationTeamConfirmationTargets,
  organizationTeamTargetResolvers,
  resolveTeamDestructiveOrganization,
  resolveTeamDestructiveTarget,
} from './team-write-common';

const teamRemovalInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  teamId: canonicalUuidSchema,
});

const teamRemovalOutputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  teamId: canonicalUuidSchema,
  removed: z.literal(true),
});

type TeamRemovalInput = z.infer<typeof teamRemovalInputSchema>;
type TeamRemovalOutput = z.infer<typeof teamRemovalOutputSchema>;

async function prepareTeamRemoval(
  input: TeamRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveTeamDestructiveTarget(context, input);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: organizationTeamConfirmationTargets(
      resolved.target.organization,
      resolved.target.team,
    ),
  };
}

async function authorizeTeamRemovalCollection(
  input: TeamRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  const resolved = await resolveTeamDestructiveOrganization(
    context,
    input.organizationId,
  );
  return resolved.ok ? { ok: true } : resolved;
}

async function reconcileTeamRemoval(
  input: TeamRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  try {
    const resolved = await resolveTeamDestructiveOrganization(
      context,
      input.organizationId,
    );
    if (!resolved.ok) return null;
    if (await organizationTeamExists(resolved.organization, input.teamId)) {
      return null;
    }

    const output = teamRemovalOutputSchema.safeParse({
      organizationId: resolved.organization.externalId,
      teamId: input.teamId,
      removed: true,
    });
    if (!output.success) return null;
    return toolSuccessResult(output.data, 'The organization team was deleted.');
  } catch {
    return null;
  }
}

async function runTeamRemoval(
  input: TeamRemovalInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<TeamRemovalOutput>> {
  const resolved = await resolveTeamDestructiveTarget(context, input);
  if (!resolved.ok) return resolved;

  try {
    await deleteSubTeam(
      { id: context.user.id },
      resolved.target.organization.externalId,
      resolved.target.team.teamId,
    );
    return {
      ok: true,
      output: {
        organizationId: resolved.target.organization.externalId,
        teamId: resolved.target.team.teamId,
        removed: true,
      },
      text: 'The organization team was deleted.',
    };
  } catch (error) {
    return { ok: false, error: mapTeamWriteError(error) };
  }
}

/** Deletes an existing organization team after destructive confirmation. */
export const orgTeamRemove = defineTool({
  name: 'org_team_remove',
  server: 'account',
  title: 'Delete a team',
  description:
    'Deletes a team by its ID within an explicitly selected organization. Only organization owners and admins can do this, and team management must be enabled.',
  group: 'org',
  access: 'destructive',
  requiredScope: 'org:destructive',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  requiresUserInteraction: true,
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'destructive',
    action: 'Delete {team} from {organization}',
    effects: [
      'Deletes the team and its data, including library items, shared plans and runs, and saved activity.',
      'Removes its skills from any collections that use them. This cannot be undone here.',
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
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-team-remove.test.ts',
    testCase:
      'matches the browser team-removal DELETE route and projects the deletion',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: teamRemovalInputSchema,
  output: teamRemovalOutputSchema,
  prepare: prepareTeamRemoval,
  authorizeCollection: authorizeTeamRemovalCollection,
  reconcile: reconcileTeamRemoval,
  run: runTeamRemoval,
});
