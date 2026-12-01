import type { ReplaceOrgProjectGrantsRequest } from '@canopy/protocol/org-projects';
import { replaceGrants } from '@/lib/tracked-workspaces/tracked-workspace-mutations';
import { parseReplaceOrgProjectGrantsRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  confirmationReceiptKey,
  readToolReceipt,
  runWithToolReceipt,
  ToolReceiptSettledError,
  type ToolReceiptResource,
  type ToolReceiptHook,
} from '../../tool-receipts';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  type AuthorizedOrgProject,
  grantsAddPrincipal,
  mapProjectWriteError,
  orgProjectGrowthEnabled,
  projectConfirmationTargets,
  PROJECT_CONFIRMATION_TARGET_RESOLVERS,
  requiresPrivateShareConfirmation,
  resolveAuthorizedOrgProject,
} from './project-write-common';
import {
  orgProjectAccessSetInputSchema,
  orgProjectWriteOutputSchema,
  type OrgProjectAccessSetInput,
  type OrgProjectWriteOutput,
} from './project-write-schemas';

const TOOL_NAME = 'org_project_access_set';
const RECEIPT_RESOURCE_KIND = 'organization_project';

function parseRequest(
  input: OrgProjectAccessSetInput,
):
  | { ok: true; request: ReplaceOrgProjectGrantsRequest }
  | { ok: false; error: ReturnType<typeof toolError> } {
  const parsed = parseReplaceOrgProjectGrantsRequest({
    authorizationVersion: input.authorizationVersion,
    grants: input.grants,
  });
  if (!parsed.ok) {
    return {
      ok: false,
      error: toolError('invalid_argument', parsed.error),
    };
  }
  return { ok: true, request: parsed.value };
}

async function rebuildProject(
  input: OrgProjectAccessSetInput,
  context: ServerAuthorizedToolContext,
  resource: ToolReceiptResource,
): Promise<ToolServiceOutcome<OrgProjectWriteOutput>> {
  if (
    resource.kind !== RECEIPT_RESOURCE_KIND ||
    resource.externalId !== input.projectId
  ) {
    return {
      ok: false,
      error: toolError('not_found', 'The organization project was not found.'),
    };
  }
  const authorized = await resolveAuthorizedOrgProject(
    context,
    input.organizationId,
    resource.externalId,
  );
  if (!authorized.ok) return authorized;
  return {
    ok: true,
    output: authorized.project.detail,
    text: 'The organization project access update was already applied.',
  };
}

async function executeAccessSet(
  input: OrgProjectAccessSetInput,
  context: ServerAuthorizedToolContext,
  authorized: AuthorizedOrgProject,
  request: ReplaceOrgProjectGrantsRequest,
  growthEnabled: boolean,
  onCommit?: ToolReceiptHook,
): Promise<ToolServiceOutcome<OrgProjectWriteOutput>> {
  const serviceRequest = requiresPrivateShareConfirmation(
    authorized.detail,
    request.grants,
  )
    ? { ...request, confirmShare: true }
    : request;

  try {
    const detail =
      onCommit === undefined
        ? await replaceGrants(
            context.user,
            input.projectId,
            serviceRequest,
            authorized.organization.externalId,
            growthEnabled,
          )
        : await replaceGrants(
            context.user,
            input.projectId,
            serviceRequest,
            authorized.organization.externalId,
            growthEnabled,
            { onCommit },
          );
    return {
      ok: true,
      output: detail,
      text: 'Replaced the organization project access grants.',
    };
  } catch (error) {
    if (error instanceof ToolReceiptSettledError) throw error;
    return { ok: false, error: mapProjectWriteError(error) };
  }
}

async function prepareAccessSet(
  input: OrgProjectAccessSetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const request = parseRequest(input);
  if (!request.ok) return request;
  const authorized = await resolveAuthorizedOrgProject(
    context,
    input.organizationId,
    input.projectId,
  );
  if (!authorized.ok) return authorized;
  if (
    !(await orgProjectGrowthEnabled(context)) &&
    grantsAddPrincipal(authorized.project.detail.grants, request.request.grants)
  ) {
    return {
      ok: false,
      error: toolError(
        'tool_disabled',
        'Adding project access is unavailable while organization project growth is disabled.',
      ),
    };
  }
  const targets: ResolvedConfirmationTarget[] = projectConfirmationTargets(
    authorized.project,
  );
  return { ok: true, resolvedTargets: targets };
}

async function reconcileAccessSet(
  input: OrgProjectAccessSetInput,
  context: ServerAuthorizedToolContext,
) {
  const key = confirmationReceiptKey(context);
  if (key === null) return null;
  try {
    const receipt = await readToolReceipt(context, TOOL_NAME, key, input);
    if (receipt === null) return null;
    const rebuilt = await rebuildProject(input, context, receipt);
    if (!rebuilt.ok) return toolErrorResult(rebuilt.error);
    const output = orgProjectWriteOutputSchema.safeParse(rebuilt.output);
    if (!output.success) return null;
    return toolSuccessResult(
      output.data,
      'The organization project access update was already applied.',
    );
  } catch {
    return null;
  }
}

/** Replaces grants through the same revisioned service as the browser route. */
export const orgProjectAccessSet = defineTool<
  OrgProjectAccessSetInput,
  OrgProjectWriteOutput
>({
  name: TOOL_NAME,
  server: 'account',
  title: 'Change who can see a project',
  description:
    'Replaces the access grants for a project you can administer in the explicitly selected organization. Use the authorization version from the latest project detail. Adding a grant follows the organization project rollout; removing grants remains available when it is off.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'sharing',
    action: 'Change access to {organization_project} in {organization}',
    effects: [
      'Replaces the project user, team, and organization access grants.',
      'Adding a grant can make a private member project visible to additional organization members.',
    ],
    targetResolvers: PROJECT_CONFIRMATION_TARGET_RESOLVERS,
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
  idempotency: 'none',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-project-access-set.test.ts',
    testCase:
      'matches the grants route service arguments while the rollout is off and grants only shrink',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgProjectAccessSetInputSchema,
  output: orgProjectWriteOutputSchema,
  prepare: prepareAccessSet,
  reconcile: reconcileAccessSet,
  run: async (input, context) => {
    const request = parseRequest(input);
    if (!request.ok) return request;
    const authorized = await resolveAuthorizedOrgProject(
      context,
      input.organizationId,
      input.projectId,
    );
    if (!authorized.ok) return authorized;
    const growthEnabled = await orgProjectGrowthEnabled(context);
    // Reject rollout-off additions before claiming a confirmation receipt.
    // replaceGrants repeats this check in its transaction as the authority.
    if (
      !growthEnabled &&
      grantsAddPrincipal(
        authorized.project.detail.grants,
        request.request.grants,
      )
    ) {
      return {
        ok: false,
        error: toolError(
          'tool_disabled',
          'Adding project access is unavailable while organization project growth is disabled.',
        ),
      };
    }
    const key = confirmationReceiptKey(context);
    if (key === null) {
      return executeAccessSet(
        input,
        context,
        authorized.project,
        request.request,
        growthEnabled,
      );
    }
    return runWithToolReceipt(
      context,
      { toolName: TOOL_NAME, key, arguments: input },
      (onCommit) =>
        executeAccessSet(
          input,
          context,
          authorized.project,
          request.request,
          growthEnabled,
          onCommit,
        ),
      (resource) => rebuildProject(input, context, resource),
    );
  },
});
