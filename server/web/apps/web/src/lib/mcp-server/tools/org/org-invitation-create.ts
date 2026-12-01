import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sendOrganizationInvite } from '@/lib/invites/send-organization-invite';
import { safeDisplayName } from '../../display-name';
import { ToolReceiptSettledError } from '../../tool-receipts';
import {
  readToolReceipt,
  runWithToolReceipt,
  type ToolReceiptResource,
} from '../../tool-receipts';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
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
  ORGANIZATION_TARGET_RESOLVER,
  organizationConfirmationTarget,
  organizationIdSchema,
  resolveOrgWrite,
  idempotencyKeySchema,
} from './common';
import {
  TEAM_TARGET_RESOLVER,
  resolveTeamWriteTarget,
} from './team-write-common';
import {
  loadOrganizationInvitationActor,
  organizationInvitationCreateOutput,
  organizationInvitationCreateOutputSchema,
  organizationInvitationServiceError,
  organizationInviteRoleSchema,
  readOrganizationInvitation,
  type OrganizationInvitationCreateOutput,
} from './invitation-write-common';

const TOOL_NAME = 'org_invitation_create';
const RESOURCE_KIND = 'organization_invitation';

const inputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  email: z.string().trim().email().max(254),
  role: organizationInviteRoleSchema,
  teamId: organizationIdSchema.optional(),
  idempotencyKey: idempotencyKeySchema,
});

type OrgInvitationCreateInput = z.infer<typeof inputSchema>;

async function resolveOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
) {
  try {
    return await resolveOrgWrite(context, organizationId, {
      minRole: 'ADMIN',
    });
  } catch (error) {
    return {
      ok: false as const,
      error: organizationInvitationServiceError(error),
    };
  }
}

async function prepare(
  input: OrgInvitationCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  let resolvedOrganization;
  let resolvedTeamName: string | null = null;
  if (input.teamId !== undefined) {
    try {
      const team = await resolveTeamWriteTarget(context, {
        organizationId: input.organizationId,
        teamId: input.teamId,
      });
      if (!team.ok) return team;
      resolvedOrganization = team.target.organization;
      resolvedTeamName = team.target.team.name;
    } catch (error) {
      return {
        ok: false,
        error: organizationInvitationServiceError(error),
      };
    }
  } else {
    const resolved = await resolveOrganization(context, input.organizationId);
    if (!resolved.ok) return resolved;
    resolvedOrganization = resolved.organization;
  }
  const actor = await loadOrganizationInvitationActor(context);
  if (!actor.ok) return actor;
  const targets = [organizationConfirmationTarget(resolvedOrganization)];
  if (resolvedTeamName !== null) {
    const displayName = safeDisplayName(resolvedTeamName);
    targets.push({
      resourceKind: 'team',
      displayName: displayName.length > 0 ? displayName : 'this team',
    });
  }
  return {
    ok: true,
    resolvedTargets: targets,
  };
}

async function rebuildInvitation(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  resource: ToolReceiptResource,
): Promise<ToolServiceOutcome<OrganizationInvitationCreateOutput>> {
  if (
    resource.kind !== RESOURCE_KIND ||
    !organizationIdSchema.safeParse(organizationId).success ||
    !organizationIdSchema.safeParse(resource.externalId).success
  ) {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization invitation could not be loaded.',
      ),
    };
  }
  const resolved = await resolveOrganization(context, organizationId);
  if (!resolved.ok) return resolved;
  const invite = await readOrganizationInvitation(
    resolved.organization.externalId,
    resource.externalId,
  );
  if (invite === null) {
    return {
      ok: false,
      error: toolError(
        'not_found',
        'The organization invitation was not found.',
      ),
    };
  }
  return {
    ok: true,
    output: invite,
    text: 'Created an organization invitation.',
  };
}

async function reconcile(
  input: OrgInvitationCreateInput,
  context: ServerAuthorizedToolContext,
) {
  const resolved = await resolveOrganization(context, input.organizationId);
  if (!resolved.ok) return toolErrorResult(resolved.error);
  const actor = await loadOrganizationInvitationActor(context);
  if (!actor.ok) return toolErrorResult(actor.error);
  try {
    const resource = await readToolReceipt(
      context,
      TOOL_NAME,
      input.idempotencyKey,
      input,
    );
    if (resource === null) return null;
    const rebuilt = await rebuildInvitation(
      context,
      resolved.organization.externalId,
      resource,
    );
    return rebuilt.ok
      ? toolSuccessResult(rebuilt.output, rebuilt.text)
      : toolErrorResult(rebuilt.error);
  } catch {
    return null;
  }
}

/** Sends one organization invitation using the account route's service path. */
export const orgInvitationCreate = defineTool<
  OrgInvitationCreateInput,
  OrganizationInvitationCreateOutput
>({
  name: TOOL_NAME,
  server: 'account',
  title: 'Invite someone',
  description:
    'Invites an email address to an explicitly selected organization as a member or admin. Requires OWNER or ADMIN access and the Teams capability.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'membership',
    action: 'Invite someone to {organization}',
    effects: [
      'Creates an organization invitation for the requested email address and role.',
      'Sends an invitation email when delivery is available.',
    ],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER, TEAM_TARGET_RESOLVER],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: true,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-invitation-create.test.ts',
    testCase:
      'matches the account invite route service arguments and returns only safe invitation identity',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: inputSchema,
  output: organizationInvitationCreateOutputSchema,
  prepare,
  reconcile,
  run: async (
    input: OrgInvitationCreateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<OrganizationInvitationCreateOutput>> => {
    const resolved = await resolveOrganization(context, input.organizationId);
    if (!resolved.ok) return resolved;
    const actor = await loadOrganizationInvitationActor(context);
    if (!actor.ok) return actor;

    return runWithToolReceipt(
      context,
      {
        toolName: TOOL_NAME,
        key: input.idempotencyKey,
        arguments: input,
      },
      async (onCommit) => {
        try {
          const outcome = await sendOrganizationInvite(
            actor.actor.user,
            {
              organizationId: resolved.organization.externalId,
              email: input.email,
              role: input.role === 'admin' ? 'ADMIN' : 'MEMBER',
              ...(input.teamId === undefined
                ? {}
                : { organizationTeamId: input.teamId }),
            },
            {
              request: actor.actor.request,
              externalId: randomUUID(),
              onCommit,
            },
          );
          const output = organizationInvitationCreateOutput(outcome.invite);
          if (output === null) {
            return {
              ok: false,
              error: toolError(
                'internal_error',
                'The organization invitation could not be loaded.',
              ),
            };
          }
          return {
            ok: true,
            output,
            text: 'Created an organization invitation.',
          };
        } catch (error) {
          if (error instanceof ToolReceiptSettledError) throw error;
          return {
            ok: false,
            error: organizationInvitationServiceError(error),
          };
        }
      },
      (resource) =>
        rebuildInvitation(context, resolved.organization.externalId, resource),
    );
  },
});
