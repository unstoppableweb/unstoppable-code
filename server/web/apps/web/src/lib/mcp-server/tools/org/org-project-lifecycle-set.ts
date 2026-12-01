import type { OrgProjectLifecycleRequest } from '@canopy/protocol/org-projects';
import { applyLifecycle } from '@/lib/tracked-workspaces/tracked-workspace-mutations';
import { parseOrgProjectLifecycleRequest } from '@/lib/tracked-workspaces/request-parsers';
import {
  confirmationReceiptKey,
  readToolReceipt,
  runWithToolReceipt,
  ToolReceiptSettledError,
  type ToolReceiptHook,
  type ToolReceiptResource,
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
  mapProjectWriteError,
  orgProjectGrowthEnabled,
  projectConfirmationTargets,
  PROJECT_CONFIRMATION_TARGET_RESOLVERS,
  resolveAuthorizedOrgProject,
} from './project-write-common';
import {
  orgProjectLifecycleSetInputSchema,
  orgProjectWriteOutputSchema,
  type OrgProjectLifecycleSetInput,
  type OrgProjectWriteOutput,
} from './project-write-schemas';

const TOOL_NAME = 'org_project_lifecycle_set';
const RECEIPT_RESOURCE_KIND = 'organization_project';

function parseRequest(
  input: OrgProjectLifecycleSetInput,
):
  | { ok: true; request: OrgProjectLifecycleRequest }
  | { ok: false; error: ReturnType<typeof toolError> } {
  const parsed = parseOrgProjectLifecycleRequest({
    revision: input.expectedRevision,
    action: input.action,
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
  input: OrgProjectLifecycleSetInput,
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
    text: 'The organization project lifecycle change was already applied.',
  };
}

async function executeLifecycleSet(
  input: OrgProjectLifecycleSetInput,
  context: ServerAuthorizedToolContext,
  authorized: AuthorizedOrgProject,
  request: OrgProjectLifecycleRequest,
  onCommit?: ToolReceiptHook,
): Promise<ToolServiceOutcome<OrgProjectWriteOutput>> {
  try {
    const applied =
      onCommit === undefined
        ? await applyLifecycle(
            context.user,
            input.projectId,
            request,
            authorized.organization.externalId,
          )
        : await applyLifecycle(
            context.user,
            input.projectId,
            request,
            authorized.organization.externalId,
            { onCommit },
          );
    // The settings page's offer to disconnect unused connections (CAN-6253)
    // isn't part of the tool's project detail.
    const { sharedConnectionsToDisconnect, ...detail } = applied;
    void sharedConnectionsToDisconnect;
    return {
      ok: true,
      output: detail,
      text:
        request.action === 'archive'
          ? 'Archived the organization project.'
          : 'Restored the organization project.',
    };
  } catch (error) {
    if (error instanceof ToolReceiptSettledError) throw error;
    return { ok: false, error: mapProjectWriteError(error) };
  }
}

async function prepareLifecycleSet(
  input: OrgProjectLifecycleSetInput,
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
    request.request.action === 'restore' &&
    !(await orgProjectGrowthEnabled(context))
  ) {
    return {
      ok: false,
      error: toolError(
        'tool_disabled',
        'Restoring organization projects is currently unavailable.',
      ),
    };
  }
  const targets: ResolvedConfirmationTarget[] = projectConfirmationTargets(
    authorized.project,
  );
  return { ok: true, resolvedTargets: targets };
}

async function reconcileLifecycleSet(
  input: OrgProjectLifecycleSetInput,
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
      'The organization project lifecycle change was already applied.',
    );
  } catch {
    return null;
  }
}

/** Archives or restores a project through the route's revisioned lifecycle service. */
export const orgProjectLifecycleSet = defineTool<
  OrgProjectLifecycleSetInput,
  OrgProjectWriteOutput
>({
  name: TOOL_NAME,
  server: 'account',
  title: 'Archive or restore a project',
  description:
    'Archives or restores a project you can administer in the explicitly selected organization. Deletion is not available here. The project revision must match the detail you loaded.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Change lifecycle for {organization_project} in {organization}',
    effects: [
      'Archiving removes this project from active organization project views; restoration makes it available again.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-project-lifecycle-set.test.ts',
    testCase:
      'matches the lifecycle route service arguments for archive without requiring growth',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgProjectLifecycleSetInputSchema,
  output: orgProjectWriteOutputSchema,
  prepare: prepareLifecycleSet,
  reconcile: reconcileLifecycleSet,
  run: async (input, context) => {
    const request = parseRequest(input);
    if (!request.ok) return request;
    const authorized = await resolveAuthorizedOrgProject(
      context,
      input.organizationId,
      input.projectId,
    );
    if (!authorized.ok) return authorized;
    if (
      request.request.action === 'restore' &&
      !(await orgProjectGrowthEnabled(context))
    ) {
      return {
        ok: false,
        error: toolError(
          'tool_disabled',
          'Restoring organization projects is currently unavailable.',
        ),
      };
    }
    const key = confirmationReceiptKey(context);
    if (key === null) {
      return executeLifecycleSet(
        input,
        context,
        authorized.project,
        request.request,
      );
    }
    return runWithToolReceipt(
      context,
      { toolName: TOOL_NAME, key, arguments: input },
      (onCommit) =>
        executeLifecycleSet(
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
