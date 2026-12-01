import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import {
  AuthorizedOrgProjectDetailLoadError,
  loadAuthorizedOrgProjectDetail,
} from '@/lib/tracked-workspaces/authorized-org-project';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import { resolveOrgRead } from './common';
import {
  orgProjectGetInputSchema,
  orgProjectGetOutputSchema,
  type OrgProjectGetInput,
  type OrgProjectGetOutput,
} from './project-schemas';

function projectReadError(error: unknown): ToolError {
  const underlyingError =
    error instanceof AuthorizedOrgProjectDetailLoadError
      ? error.originalError
      : error;
  if (
    underlyingError instanceof TrackedWorkspaceServiceError &&
    underlyingError.status === 403
  ) {
    return toolError(
      'role_required',
      'A higher organization role is required.',
    );
  }
  if (
    underlyingError instanceof TrackedWorkspaceServiceError &&
    underlyingError.status === 400
  ) {
    return toolError('invalid_argument', underlyingError.message);
  }
  if (
    underlyingError instanceof TrackedWorkspaceServiceError &&
    underlyingError.status === 404
  ) {
    return toolError('not_found', 'The organization project was not found.');
  }
  return toolError(
    'internal_error',
    'The organization project could not be loaded.',
  );
}

/** Loads one project detail only when the caller can administer that project. */
export const orgProjectGet = defineTool<
  OrgProjectGetInput,
  OrgProjectGetOutput
>({
  name: 'org_project_get',
  server: 'account',
  title: 'Organization project detail',
  description:
    'Loads the full detail and access grants for a project you can administer in the specified organization.',
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/projects.test.ts',
    testCase:
      'uses resource-level ADMINISTER, permits a member creator, and returns route detail',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgProjectGetInputSchema,
  output: orgProjectGetOutputSchema,
  run: async (input, context) => {
    const target = await resolveOrgRead(context, input.organizationId, {
      minRole: null,
    });
    if (!target.ok) return target;

    try {
      const detail = await loadAuthorizedOrgProjectDetail(
        context.user,
        target.organization.externalId,
        input.projectId,
      );
      if (detail === null) {
        return {
          ok: false,
          error: toolError(
            'not_found',
            'The organization project was not found.',
          ),
        };
      }
      return {
        ok: true,
        output: detail,
        text: `Loaded organization project ${detail.name}.`,
      };
    } catch (error) {
      return { ok: false, error: projectReadError(error) };
    }
  },
});
