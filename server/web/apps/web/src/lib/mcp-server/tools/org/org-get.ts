import { getOrganizationDetail } from '@/lib/teams/team-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import type { OrganizationDetail } from '@/lib/teams/types';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import { resolveOrgRead, organizationRoleWire } from './common';
import {
  ORGANIZATION_DETAIL_MEMBER_CAP,
  ORGANIZATION_DETAIL_SUBTEAM_CAP,
  organizationGetInputSchema,
  organizationGetOutputSchema,
  type OrganizationGetOutput,
} from './organization-schemas';

function failureFor(error: unknown): ToolError {
  if (error instanceof TeamServiceError) {
    if (error.status === 400) {
      return toolError('invalid_argument', 'The organization ID is invalid.');
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required to view this organization.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', 'This organization was not found.');
    }
  }
  return toolError(
    'internal_error',
    'Organization details could not be loaded.',
  );
}

/**
 * The member and team lists share this many encoded bytes, so the whole
 * result (fixed fields at most a few KiB) stays under the 64 KiB bound.
 */
const DETAIL_LIST_BUDGET_BYTES = 48 * 1024;

/** The leading items, in route order, up to the count cap and byte budget. */
function takeWithinBudget<T>(
  items: readonly T[],
  cap: number,
  budget: { remaining: number },
): { items: T[]; truncated: boolean } {
  const taken: T[] = [];
  for (const item of items) {
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (taken.length === cap || bytes > budget.remaining) {
      return { items: taken, truncated: true };
    }
    budget.remaining -= bytes;
    taken.push(item);
  }
  return { items: taken, truncated: false };
}

function projectOrganizationDetail(
  detail: OrganizationDetail,
): OrganizationGetOutput {
  const budget = { remaining: DETAIL_LIST_BUDGET_BYTES };
  const members = takeWithinBudget(
    detail.members.map((member) => ({
      memberId: member.id,
      name: member.name,
      email: member.email,
      role: organizationRoleWire(member.role),
    })),
    ORGANIZATION_DETAIL_MEMBER_CAP,
    budget,
  );
  const subTeams = takeWithinBudget(
    detail.subTeams.map((subTeam) => ({
      id: subTeam.id,
      name: subTeam.name,
      memberCount: subTeam.memberCount,
    })),
    ORGANIZATION_DETAIL_SUBTEAM_CAP,
    budget,
  );
  return {
    id: detail.id,
    name: detail.name,
    isPersonal: detail.isPersonal === true,
    viewerRole: organizationRoleWire(detail.viewerRole),
    members: members.items,
    membersTruncated: members.truncated,
    subTeams: subTeams.items,
    subTeamsTruncated: subTeams.truncated,
    usageStatsMinRole: organizationRoleWire(detail.usageStatsMinRole),
    canViewUsageStats: detail.canViewUsageStats,
    logoUrl: detail.logoUrl,
    githubConnection: {
      connected: detail.githubConnection.connected,
      accountLogin: detail.githubConnection.accountLogin,
    },
    enforcedSync: {
      transcripts: detail.enforcedSync?.transcripts ?? null,
      plans: detail.enforcedSync?.plans ?? null,
      metadata: detail.enforcedSync?.metadata ?? null,
      summaries: detail.enforcedSync?.summaries ?? null,
    },
    enforceMemberDataSharing: detail.enforceMemberDataSharing ?? false,
    allowExternalContainerSharing:
      detail.allowExternalContainerSharing ?? false,
    allowPublicArtifactSharing: detail.allowPublicArtifactSharing ?? false,
  };
}

/** Reads the explicitly selected organization using the browser route's safe detail. */
export const orgGet = defineTool({
  name: 'org_get',
  server: 'account',
  title: 'See an organization',
  description:
    "Shows an organization you belong to: its members, teams and settings, as the organization's page shows them to you. Long member and team lists are cut short and flagged.",
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: 'MEMBER',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/organizations.test.ts',
    testCase:
      'projects the actual organization detail route with visible members, teams, and settings',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: organizationGetInputSchema,
  output: organizationGetOutputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<OrganizationGetOutput>> => {
    const resolved = await resolveOrgRead(context, input.organizationId, {
      minRole: 'MEMBER',
      allowPersonal: true,
    });
    if (!resolved.ok) return resolved;

    try {
      const detail = await getOrganizationDetail(
        { id: context.user.id },
        input.organizationId,
        { allowPersonal: true },
      );
      const output = projectOrganizationDetail(detail);
      return {
        ok: true,
        output,
        text: `Loaded organization details for ${detail.name}.`,
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  },
});
