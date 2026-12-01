import type { UpdateOrgProjectRequest } from '@canopy/protocol/org-projects';
import { updateProject } from '@/lib/tracked-workspaces/tracked-workspace-mutations';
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
  projectConfirmationTargets,
  PROJECT_CONFIRMATION_TARGET_RESOLVERS,
  resolveAuthorizedOrgProject,
  mapProjectWriteError,
} from './project-write-common';
import {
  orgProjectUpdateInputSchema,
  orgProjectWriteOutputSchema,
  type OrgProjectUpdateInput,
  type OrgProjectWriteOutput,
} from './project-write-schemas';
import { parseUpdateOrgProjectRequest } from '@/lib/tracked-workspaces/request-parsers';

const TOOL_NAME = 'org_project_update';
const RECEIPT_RESOURCE_KIND = 'organization_project';

function parseRequest(
  input: OrgProjectUpdateInput,
):
  | { ok: true; request: UpdateOrgProjectRequest }
  | { ok: false; error: ReturnType<typeof toolError> } {
  const parsed = parseUpdateOrgProjectRequest({
    revision: input.expectedRevision,
    name: input.name,
    description: input.description,
    privateMemory: input.privateMemory,
  });
  if (!parsed.ok) {
    return {
      ok: false,
      error: toolError('invalid_argument', parsed.error),
    };
  }
  if (
    parsed.value.name === undefined &&
    parsed.value.description === undefined &&
    parsed.value.privateMemory === undefined
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'At least one project field must be provided.',
      ),
    };
  }
  return { ok: true, request: parsed.value };
}

async function rebuildProject(
  input: OrgProjectUpdateInput,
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
    text: 'The organization project update was already applied.',
  };
}

async function executeUpdate(
  input: OrgProjectUpdateInput,
  context: ServerAuthorizedToolContext,
  authorized: AuthorizedOrgProject,
  request: UpdateOrgProjectRequest,
  onCommit?: ToolReceiptHook,
): Promise<ToolServiceOutcome<OrgProjectWriteOutput>> {
  try {
    const detail =
      onCommit === undefined
        ? await updateProject(
            context.user,
            input.projectId,
            request,
            authorized.organization.externalId,
          )
        : await updateProject(
            context.user,
            input.projectId,
            request,
            authorized.organization.externalId,
            { onCommit },
          );
    return {
      ok: true,
      output: detail,
      text: 'Updated the organization project.',
    };
  } catch (error) {
    if (error instanceof ToolReceiptSettledError) throw error;
    return { ok: false, error: mapProjectWriteError(error) };
  }
}

async function prepareUpdate(
  input: OrgProjectUpdateInput,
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
  const targets: ResolvedConfirmationTarget[] = projectConfirmationTargets(
    authorized.project,
  );
  return { ok: true, resolvedTargets: targets };
}

async function reconcileUpdate(
  input: OrgProjectUpdateInput,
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
      'The organization project update was already applied.',
    );
  } catch {
    return null;
  }
}

/** Updates project metadata using the same revisioned service as the browser route. */
export const orgProjectUpdate = defineTool<
  OrgProjectUpdateInput,
  OrgProjectWriteOutput
>({
  name: TOOL_NAME,
  server: 'account',
  title: 'Change an organization project',
  description:
    'Updates metadata for a project you can administer in the explicitly selected organization. The project revision must match the detail you loaded.',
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
    class: 'content',
    action: 'Change {organization_project} in {organization}',
    effects: [
      'Changes the selected organization project name, description, or private-memory setting.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-project-update.test.ts',
    testCase:
      'matches PATCH service arguments, including wind-down operation with no growth gate',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgProjectUpdateInputSchema,
  output: orgProjectWriteOutputSchema,
  prepare: prepareUpdate,
  reconcile: reconcileUpdate,
  run: async (input, context) => {
    const request = parseRequest(input);
    if (!request.ok) return request;
    const authorized = await resolveAuthorizedOrgProject(
      context,
      input.organizationId,
      input.projectId,
    );
    if (!authorized.ok) return authorized;
    const key = confirmationReceiptKey(context);
    if (key === null) {
      return executeUpdate(input, context, authorized.project, request.request);
    }
    return runWithToolReceipt(
      context,
      { toolName: TOOL_NAME, key, arguments: input },
      (onCommit) =>
        executeUpdate(
          input,
          context,
          authorized.project,
          request.request,
          onCommit,
        ),
      (resource) => rebuildProject(input, context, resource),
    );
  },
});
