import type { DigestArchiveItem } from '@/lib/digests/digest-profile-contracts';
import {
  DigestProfileError,
  listMemberProfileDigests,
} from '@/lib/digests/digest-profile-service';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import type { PipelineApiItem } from '@canopy/protocol/pipelines';
import type { SharedPlanSummary } from '@canopy/protocol/plans';
import type { SharedRunSummary } from '@canopy/protocol/runs';
import { listSharedPipelinesByMember } from '@/lib/pipelines/pipeline-service';
import { listSharedPlansByMember } from '@/lib/plans/plan-service';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { listSharedRunsByMember } from '@/lib/runs/run-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { resolveOrgRead } from './common';
import {
  externalIdNextCursor,
  InvalidMemberCursorError,
  orderMemberProfileDigests,
  pageAuthorizedMemberItems,
} from './member-cursor';
import {
  ORG_MEMBER_GET_DEFAULT_LIMIT,
  orgMemberGetInputSchema,
  orgMemberGetOutputSchema,
  type OrgMemberGetInput,
  type OrgMemberGetOutput,
} from './member-schemas';

function failureFor(error: unknown): ToolError {
  if (error instanceof InvalidMemberCursorError) {
    return toolError(
      'invalid_argument',
      'The member section cursor is invalid.',
    );
  }
  if (
    error instanceof TeamServiceError ||
    error instanceof DigestProfileError
  ) {
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The member section arguments are invalid.',
      );
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'Organization member access is required.',
      );
    }
    if (error.status === 404) {
      return toolError(
        'not_found',
        'The organization member or shared item was not found.',
      );
    }
  }
  return toolError(
    'internal_error',
    'The organization member section could not be read.',
  );
}

function boundedText(value: string, maxLength: number): string {
  return value.slice(0, maxLength);
}

function projectPlan(plan: SharedPlanSummary) {
  if (plan.shareScope !== 'team' && plan.shareScope !== 'organization') {
    throw new Error('The member plan is not shared with this organization');
  }
  return {
    id: plan.id,
    title: boundedText(plan.title, 256),
    repositoryNames: plan.repositories
      .slice(0, 5)
      .map((repository) => boundedText(repository.repoName, 128)),
    shareScope: plan.shareScope,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function projectRun(run: SharedRunSummary) {
  if (run.shareScope !== 'organization') {
    throw new Error('The member run is not shared with this organization');
  }
  return {
    id: run.id,
    title: boundedText(run.title, 256),
    shareScope: run.shareScope,
    status: boundedText(run.status, 64),
    provider: boundedText(run.provider, 64),
    model: run.model === null ? null : boundedText(run.model, 128),
    turnCount: run.turnCount,
    toolUseCount: run.toolUseCount,
    totalCostUsd: run.totalCostUsd,
    durationMs: run.durationMs,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

function projectPipeline(pipeline: PipelineApiItem) {
  if (
    pipeline.shareScope !== 'team' &&
    pipeline.shareScope !== 'organization'
  ) {
    throw new Error('The member pipeline is not shared with this organization');
  }
  return {
    id: pipeline.id,
    name: boundedText(pipeline.name, 256),
    description: boundedText(pipeline.description, 512),
    icon: boundedText(pipeline.icon, 64),
    version: boundedText(pipeline.version, 64),
    triggerTypes: pipeline.triggerTypes,
    shareScope: pipeline.shareScope,
    createdAt: pipeline.createdAt,
    updatedAt: pipeline.updatedAt,
  };
}

function projectDigest(item: DigestArchiveItem): DigestArchiveItem {
  return {
    externalId: item.externalId,
    cadence: item.cadence,
    periodStart: item.periodStart,
    periodEnd: item.periodEnd,
    headline: item.headline === null ? null : boundedText(item.headline, 512),
    variant: item.variant,
    status: item.status,
    billedCredits: item.billedCredits,
    createdAt: item.createdAt,
  };
}

async function runOrgMemberGet(
  input: OrgMemberGetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<OrgMemberGetOutput>> {
  let organization: Awaited<ReturnType<typeof resolveOrgRead>>;
  try {
    organization = await resolveOrgRead(context, input.organizationId, {
      minRole: 'MEMBER',
    });
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization could not be validated.',
      ),
    };
  }
  if (!organization.ok) return organization;

  const limit = input.limit ?? ORG_MEMBER_GET_DEFAULT_LIMIT;
  if (input.section === 'digests') {
    let digestsEnabled = false;
    try {
      digestsEnabled = await isDigestsEnabled('digest-list');
    } catch {
      // A flag-provider failure fails closed, matching the digest list route.
    }
    if (!digestsEnabled) {
      return {
        ok: false,
        error: toolError(
          'tool_disabled',
          'The member digest section is not available.',
        ),
      };
    }

    try {
      // Featured only, even for the caller: their full archive needs digests:read.
      const archive = await listMemberProfileDigests({
        viewerUserId: context.user.id,
        organizationExternalId: organization.organization.externalId,
        memberExternalId: input.memberId,
        scope: 'featured',
      });
      const ordered = orderMemberProfileDigests(archive);
      const page = pageAuthorizedMemberItems(
        ordered,
        input.cursor ?? null,
        limit,
      );
      return {
        ok: true,
        output: {
          section: 'digests',
          items: page.items.map(projectDigest),
          nextCursor: page.nextCursor,
        },
        text: `Returned ${page.items.length} member digest${page.items.length === 1 ? '' : 's'}.`,
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  }

  let apiUser;
  try {
    apiUser = await getCanopyApiUserById(context.user.id);
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization member could not be loaded.',
      ),
    };
  }
  if (!apiUser) {
    return {
      ok: false,
      error: toolError(
        'not_found',
        'The organization member could not be loaded.',
      ),
    };
  }

  const opts = {
    limit,
    ...(input.cursor == null ? {} : { externalCursor: input.cursor }),
  };
  try {
    if (input.section === 'plans') {
      const page = await listSharedPlansByMember(
        apiUser,
        organization.organization.externalId,
        input.memberId,
        opts,
      );
      const items = page.items.map(projectPlan);
      return {
        ok: true,
        output: {
          section: 'plans',
          items,
          nextCursor: externalIdNextCursor(page.nextCursor, page.items),
        },
        text: `Returned ${items.length} member plan${items.length === 1 ? '' : 's'}.`,
      };
    }
    if (input.section === 'runs') {
      const page = await listSharedRunsByMember(
        apiUser,
        organization.organization.externalId,
        input.memberId,
        opts,
      );
      const items = page.items.map(projectRun);
      return {
        ok: true,
        output: {
          section: 'runs',
          items,
          nextCursor: externalIdNextCursor(page.nextCursor, page.items),
        },
        text: `Returned ${items.length} member run${items.length === 1 ? '' : 's'}.`,
      };
    }

    const page = await listSharedPipelinesByMember(
      apiUser,
      organization.organization.externalId,
      input.memberId,
      opts,
    );
    const items = page.items.map(projectPipeline);
    return {
      ok: true,
      output: {
        section: 'pipelines',
        items,
        nextCursor: externalIdNextCursor(page.nextCursor, page.items),
      },
      text: `Returned ${items.length} member pipeline${items.length === 1 ? '' : 's'}.`,
    };
  } catch (error) {
    return { ok: false, error: failureFor(error) };
  }
}

/** Reads one explicitly selected, Teams-backed member profile section. */
export const orgMemberGet = defineTool({
  name: 'org_member_get',
  server: 'account',
  title: 'Read organization member work',
  description:
    'Reads one section of an explicitly selected organization member profile: shared plans, shared runs, shared pipelines, or digests. Cross-member visibility requires Teams; cursors are scoped external UUIDs.',
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: 'MEMBER',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: ORG_MEMBER_GET_DEFAULT_LIMIT,
    maxLimit: ORG_MEMBER_GET_DEFAULT_LIMIT,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/member.test.ts',
    testCase:
      'matches the actual shared-plan GET route projection and emits UUID cursors',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgMemberGetInputSchema,
  output: orgMemberGetOutputSchema,
  run: runOrgMemberGet,
});
