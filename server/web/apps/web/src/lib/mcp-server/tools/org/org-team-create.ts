import { z } from 'zod';
import { createSubTeam } from '@/lib/teams/team-service';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  readToolReceipt,
  runWithToolReceipt,
  ToolReceiptSettledError,
  type ToolReceiptResource,
} from '../../tool-receipts';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  idempotencyKeySchema,
  organizationIdSchema,
  ORGANIZATION_TARGET_RESOLVER,
} from './common';
import {
  mapTeamWriteError,
  organizationTeamConfirmationTargets,
  organizationTeamOutputSchema,
  readOrganizationTeam,
  resolveTeamCreateOrganization,
  teamNameSchema,
  type OrganizationTeamOutput,
} from './team-write-common';

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  name: teamNameSchema,
  idempotencyKey: idempotencyKeySchema,
});

type CreateInput = z.infer<typeof inputSchema>;

async function prepareCreate(
  input: CreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveTeamCreateOrganization(
    context,
    input.organizationId,
  );
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: organizationTeamConfirmationTargets(resolved.organization),
  };
}

async function rebuildCreatedTeam(
  organizationId: string,
  resource: ToolReceiptResource,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<OrganizationTeamOutput>> {
  if (resource.kind !== 'organization_team') {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization team could not be loaded.',
      ),
    };
  }
  const resolved = await resolveTeamCreateOrganization(context, organizationId);
  if (!resolved.ok) return resolved;
  const lookup = await readOrganizationTeam(
    resolved.organization,
    resource.externalId,
  );
  if (!lookup.ok) return lookup;
  return {
    ok: true,
    output: lookup.team,
    text: 'The team was created.',
  };
}

/** Creates an organization team once per idempotency key. */
export const orgTeamCreate = defineTool({
  name: 'org_team_create',
  server: 'account',
  title: 'Create a team',
  description:
    'Creates a team with the specified name in an explicitly selected organization. Requires organization OWNER or ADMIN access and the Teams capability.',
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
    action: 'Create a team in {organization}',
    effects: ['Creates a new team with the requested name and no members.'],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER],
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
    idempotentHint: false,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-team-create.test.ts',
    testCase:
      'matches the browser team-create route service arguments and creates one team',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: inputSchema,
  output: organizationTeamOutputSchema,
  prepare: prepareCreate,
  reconcile: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ) => {
    const resolved = await resolveTeamCreateOrganization(
      context,
      input.organizationId,
    );
    if (!resolved.ok) return toolErrorResult(resolved.error);
    const receipt = await readToolReceipt(
      context,
      'org_team_create',
      input.idempotencyKey,
      input,
    );
    if (receipt === null) return null;
    const rebuilt = await rebuildCreatedTeam(
      input.organizationId,
      receipt,
      context,
    );
    return rebuilt.ok
      ? toolSuccessResult(rebuilt.output, rebuilt.text)
      : toolErrorResult(rebuilt.error);
  },
  run: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<OrganizationTeamOutput>> => {
    const resolved = await resolveTeamCreateOrganization(
      context,
      input.organizationId,
    );
    if (!resolved.ok) return resolved;

    return runWithToolReceipt(
      context,
      {
        toolName: 'org_team_create',
        key: input.idempotencyKey,
        arguments: input,
      },
      async (onCommit) => {
        let createdTeamId: string | undefined;
        try {
          await createSubTeam(
            { id: context.user.id },
            resolved.organization.externalId,
            { name: input.name },
            {
              onCommit: async (tx, resource) => {
                createdTeamId = resource.externalId;
                await onCommit(tx, resource);
              },
            },
          );
        } catch (error) {
          if (error instanceof ToolReceiptSettledError) throw error;
          return {
            ok: false,
            error: mapTeamWriteError(error, { duplicateName: true }),
          };
        }
        if (createdTeamId === undefined) {
          return {
            ok: false,
            error: toolError(
              'internal_error',
              'The organization team could not be loaded.',
            ),
          };
        }
        const lookup = await readOrganizationTeam(
          resolved.organization,
          createdTeamId,
        );
        if (!lookup.ok) return lookup;
        return {
          ok: true,
          output: lookup.team,
          text: 'The team was created.',
        };
      },
      (resource) => rebuildCreatedTeam(input.organizationId, resource, context),
    );
  },
});
