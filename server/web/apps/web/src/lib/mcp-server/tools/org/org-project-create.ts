import { randomUUID } from 'node:crypto';
import type { CreateOrgProjectOutcome } from '@canopy/protocol/org-projects';
import {
  AuthorizedOrgProjectDetailLoadError,
  loadAuthorizedOrgProjectDetail,
} from '@/lib/tracked-workspaces/authorized-org-project';
import { createOrganizationProjects } from '@/lib/tracked-workspaces/tracked-workspace-mutations';
import { verifyRepositoryInInstallation } from '@/lib/tracked-workspaces/repository-verification';
import { defineTool } from '../../define-tool';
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
  ORGANIZATION_TARGET_RESOLVER,
  organizationConfirmationTarget,
  resolveOrgWrite,
} from './common';
import {
  orgProjectCreateInputSchema,
  orgProjectCreateOutputSchema,
  orgProjectCreateServiceError,
  orgProjectCreationEnabled,
  orgProjectCreationUnavailable,
  projectCreateOutput,
  type OrgProjectCreateInput,
  type OrgProjectCreateOutput,
} from './project-write-create';

const TOOL_NAME = 'org_project_create';
const RECEIPT_RESOURCE_KIND = 'organization_project';

function unavailableOrganizationProject() {
  return toolError('not_found', 'The organization project was not found.');
}

function receiptMismatch() {
  return toolError(
    'internal_error',
    'The organization project could not be loaded.',
  );
}

function projectCreateOutcome(result: {
  results: CreateOrgProjectOutcome[];
}):
  | { ok: true; output: OrgProjectCreateOutput; text: string }
  | { ok: false; error: ReturnType<typeof toolError> } {
  if (result.results.length !== 1) {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization project could not be created.',
      ),
    };
  }

  const outcome = result.results[0];
  if (outcome === undefined) {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization project could not be created.',
      ),
    };
  }
  if (outcome.outcome === 'error') {
    return {
      ok: false,
      error:
        outcome.error === 'repository-not-in-installation'
          ? toolError(
              'not_found',
              'The repository was not found in this organization’s GitHub installation.',
            )
          : toolError(
              'internal_error',
              'The organization project could not be created for this repository.',
            ),
    };
  }
  if (outcome.project === undefined) {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization project could not be created.',
      ),
    };
  }

  return {
    ok: true,
    output: projectCreateOutput(outcome.project),
    text: `Organization project ${outcome.project.name} is available.`,
  };
}

async function rebuildProject(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  resource: ToolReceiptResource,
): Promise<
  | { ok: true; output: OrgProjectCreateOutput; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  if (
    resource.kind !== RECEIPT_RESOURCE_KIND ||
    !orgProjectCreateInputSchema.shape.organizationId.safeParse(organizationId)
      .success ||
    !orgProjectCreateInputSchema.shape.organizationId.safeParse(
      resource.externalId,
    ).success
  ) {
    return { ok: false, error: receiptMismatch() };
  }

  try {
    const detail = await loadAuthorizedOrgProjectDetail(
      context.user,
      organizationId,
      resource.externalId,
    );
    if (detail === null)
      return { ok: false, error: unavailableOrganizationProject() };
    return {
      ok: true,
      output: projectCreateOutput(detail),
      text: `Organization project ${detail.name} is available.`,
    };
  } catch (error) {
    const cause =
      error instanceof AuthorizedOrgProjectDetailLoadError
        ? error.originalError
        : error;
    return { ok: false, error: orgProjectCreateServiceError(cause) };
  }
}

async function resolveOrganization(
  input: OrgProjectCreateInput,
  context: ServerAuthorizedToolContext,
) {
  try {
    return await resolveOrgWrite(context, input.organizationId, {
      minRole: 'ADMIN',
    });
  } catch (error) {
    return { ok: false as const, error: orgProjectCreateServiceError(error) };
  }
}

async function availableForWrite(
  context: ServerAuthorizedToolContext,
): Promise<ReturnType<typeof orgProjectCreationUnavailable> | null> {
  return (await orgProjectCreationEnabled(context.user))
    ? null
    : orgProjectCreationUnavailable();
}

async function prepare(
  input: OrgProjectCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  // Keep this order aligned with the browser API: resolve the explicit write
  // target before consulting rollout state or the project service.
  const target = await resolveOrganization(input, context);
  if (!target.ok) return target;
  const unavailable = await availableForWrite(context);
  if (unavailable !== null) return { ok: false, error: unavailable };
  return {
    ok: true,
    resolvedTargets: [organizationConfirmationTarget(target.organization)],
  };
}

async function reconcile(
  input: OrgProjectCreateInput,
  context: ServerAuthorizedToolContext,
) {
  const target = await resolveOrganization(input, context);
  if (!target.ok) return toolErrorResult(target.error);
  const unavailable = await availableForWrite(context);
  if (unavailable !== null) return toolErrorResult(unavailable);
  try {
    const resource = await readToolReceipt(
      context,
      TOOL_NAME,
      input.idempotencyKey,
      input,
    );
    if (resource === null) return null;
    const rebuilt = await rebuildProject(
      context,
      target.organization.externalId,
      resource,
    );
    return rebuilt.ok
      ? toolSuccessResult(rebuilt.output, rebuilt.text)
      : toolErrorResult(rebuilt.error);
  } catch {
    // An unavailable receipt read is unknown completion, never permission to
    // replay the write from confirmation reconciliation.
    return null;
  }
}

/** Creates exactly one verified GitHub-backed organization project. */
export const orgProjectCreate = defineTool<
  OrgProjectCreateInput,
  OrgProjectCreateOutput
>({
  name: TOOL_NAME,
  server: 'account',
  title: 'Create an organization project',
  description:
    'Creates one organization project from a repository available to that organization’s GitHub App installation.',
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
    class: 'content',
    action: 'Create an organization project in {organization}',
    effects: [
      'Creates one project definition backed by the repository selected for this organization.',
      'The repository is checked against the organization’s GitHub App installation before it is added.',
      'The requested project grants control who can discover and use it.',
    ],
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
    openWorldHint: true,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-project-create.test.ts',
    testCase:
      'calls the same project route service with one repository and verified GitHub installation access',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: orgProjectCreateInputSchema,
  output: orgProjectCreateOutputSchema,
  prepare,
  reconcile,
  run: async (input, context) => {
    // Authorization is intentionally before the browser rollout lookup and
    // before the receipt claim, so refused callers do not claim idempotency keys.
    const target = await resolveOrganization(input, context);
    if (!target.ok) return target;
    const unavailable = await availableForWrite(context);
    if (unavailable !== null) return { ok: false, error: unavailable };

    return runWithToolReceipt<OrgProjectCreateOutput>(
      context,
      {
        toolName: TOOL_NAME,
        key: input.idempotencyKey,
        arguments: input,
      },
      async (onCommit) => {
        try {
          const result = await createOrganizationProjects(
            context.user,
            target.organization.externalId,
            {
              repositories: [input.repository],
              grants: input.grants,
              ...(input.privateMemory === undefined
                ? {}
                : { privateMemory: input.privateMemory }),
            },
            {
              verifyRepository: verifyRepositoryInInstallation,
              externalId: randomUUID(),
              onCommit,
            },
          );
          return projectCreateOutcome(result);
        } catch (error) {
          // The service transaction must roll back when another same-key call
          // settled first; only runWithToolReceipt may rebuild that receipt.
          if (error instanceof ToolReceiptSettledError) throw error;
          return { ok: false, error: orgProjectCreateServiceError(error) };
        }
      },
      (resource) =>
        rebuildProject(context, target.organization.externalId, resource),
    );
  },
});
