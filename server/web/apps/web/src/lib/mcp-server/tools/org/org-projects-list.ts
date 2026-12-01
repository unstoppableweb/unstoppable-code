import { prisma } from '@/lib/prisma';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import type {
  OrgProjectDetail,
  OrgProjectPage,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import {
  createOrganizationProjectCursor,
  listOrganizationProjects,
} from '@/lib/tracked-workspaces/tracked-workspace-service';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { resolveOrgRead } from './common';
import {
  orgProjectsListInputSchema,
  orgProjectsListOutputSchema,
  type OrgProjectsListInput,
  type OrgProjectsListOutput,
} from './project-schemas';

async function loadBrowserFeatureIdentity(
  context: ServerAuthorizedToolContext,
): Promise<BrowserFeatureFlagUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: context.user.id },
    select: { externalId: true, email: true, name: true, role: true },
  });
  if (!user || user.externalId !== context.user.externalId) return null;
  return {
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
  };
}

async function memberCatalogEnabled(
  context: ServerAuthorizedToolContext,
): Promise<boolean> {
  try {
    const featureIdentity = await loadBrowserFeatureIdentity(context);
    if (featureIdentity === null) return false;
    return await isCanopyOrgProjectsEnabledForBrowserUser(featureIdentity);
  } catch {
    return false;
  }
}

function projectReadError(error: unknown): ToolError {
  if (error instanceof TrackedWorkspaceServiceError && error.status === 403) {
    return toolError(
      'role_required',
      'A higher organization role is required.',
    );
  }
  if (error instanceof TrackedWorkspaceServiceError && error.status === 400) {
    return toolError('invalid_argument', error.message);
  }
  if (error instanceof TrackedWorkspaceServiceError && error.status === 404) {
    return toolError('not_found', 'The organization project was not found.');
  }
  return toolError(
    'internal_error',
    'The organization projects could not be loaded.',
  );
}

function projectPageOutput<T extends OrgProjectSummary | OrgProjectDetail>(
  page: OrgProjectPage<T>,
): OrgProjectsListOutput {
  const lastItem = page.data.at(-1);
  let nextCursor: string | null = null;
  if (page.nextCursor !== null) {
    if (lastItem === undefined) {
      throw new Error('A non-terminal project page must contain an item.');
    }
    nextCursor = lastItem.id;
  }
  return {
    items: page.data,
    nextCursor,
  };
}

/** Lists the member-visible or administrator-management project view. */
export const orgProjectsList = defineTool<
  OrgProjectsListInput,
  OrgProjectsListOutput
>({
  name: 'org_projects_list',
  server: 'account',
  title: 'Organization projects',
  description:
    'Lists organization projects visible to you, or the shared project management view when your organization role allows it.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/projects.test.ts',
    testCase:
      'uses the same route service arguments and item projections, exposing UUID pagination',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgProjectsListInputSchema,
  output: orgProjectsListOutputSchema,
  run: async (input, context) => {
    const target = await resolveOrgRead(context, input.organizationId, {
      minRole: input.view === 'management' ? 'ADMIN' : 'MEMBER',
    });
    if (!target.ok) return target;

    if (input.view === 'member' && !(await memberCatalogEnabled(context))) {
      return {
        ok: false,
        error: toolError(
          'tool_disabled',
          'Organization project discovery is not available.',
        ),
      };
    }

    try {
      let serviceCursor: string | undefined;
      if (input.cursor !== undefined && input.cursor !== null) {
        const resolvedCursor = await createOrganizationProjectCursor(
          context.user,
          target.organization.externalId,
          input.view,
          input.cursor,
        );
        if (resolvedCursor === null) {
          return {
            ok: false,
            error: toolError(
              'invalid_argument',
              'The cursor project is absent from this organization project view.',
            ),
          };
        }
        serviceCursor = resolvedCursor;
      }

      const options = {
        limit: input.limit,
        ...(serviceCursor === undefined ? {} : { cursor: serviceCursor }),
      };
      const page =
        input.view === 'management'
          ? await listOrganizationProjects(
              context.user,
              target.organization.externalId,
              'management',
              options,
            )
          : await listOrganizationProjects(
              context.user,
              target.organization.externalId,
              'member',
              options,
            );
      const output = projectPageOutput(page);
      return {
        ok: true,
        output,
        text: `Loaded ${output.items.length} organization projects.`,
      };
    } catch (error) {
      return { ok: false, error: projectReadError(error) };
    }
  },
});
