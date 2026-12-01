import {
  InviteServiceError,
  listOpenOrganizationInvites,
} from '@/lib/invite-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import { resolveOrgRead, organizationRoleWire } from './common';
import {
  organizationInvitationsListInputSchema,
  organizationInvitationsListOutputSchema,
  type OrganizationInvitationsListOutput,
} from './invitation-schemas';

function failureFor(error: unknown): ToolError {
  if (
    error instanceof InviteServiceError ||
    error instanceof TeamServiceError
  ) {
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The organization invitation page is invalid.',
      );
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'An organization OWNER or ADMIN role is required.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', 'The organization was not found.');
    }
  }
  return toolError(
    'internal_error',
    'The organization invitations could not be read.',
  );
}

/** Lists the open invitations for one explicitly selected organization. */
export const orgInvitationsList = defineTool({
  name: 'org_invitations_list',
  server: 'account',
  title: 'List organization invitations',
  description:
    'Lists open invitations for an explicitly selected organization. Owners see all creators’ invitations; Admins see only their own.',
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'new',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 100,
    cursorType: 'UUID',
  },
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/invitations.test.ts',
    testCase:
      'matches all safe account-route fields for shared rows and includes org invitations from other creators',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: organizationInvitationsListInputSchema,
  output: organizationInvitationsListOutputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<OrganizationInvitationsListOutput>> => {
    const resolved = await resolveOrgRead(context, input.organizationId, {
      minRole: 'ADMIN',
    });
    if (!resolved.ok) return resolved;

    try {
      const page = await listOpenOrganizationInvites(
        { id: context.user.id },
        resolved.organization.externalId,
        {
          limit: input.limit,
          ...(input.cursor === undefined || input.cursor === null
            ? {}
            : { cursor: input.cursor }),
        },
      );
      return {
        ok: true,
        output: {
          items: page.items.map(({ role, ...invite }) => ({
            ...invite,
            role: role === null ? null : organizationRoleWire(role),
          })),
          nextCursor: page.nextCursor,
        },
        text: `Returned ${page.items.length} open organization invitations.`,
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  },
});
