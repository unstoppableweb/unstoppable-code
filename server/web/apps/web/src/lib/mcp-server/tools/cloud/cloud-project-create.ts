import {
  projectCreateInputSchema,
  projectCreateResultSchema,
  type ProjectCreateInput,
  type ProjectCreateResult,
} from '@canopy/protocol/portable-tasks';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudAccountProvisioningError,
  CloudNotFoundError,
  CloudOwnerOrganizationNotFoundError,
  CloudWorkspaceProvisioningError,
  createWorkspace,
  resolveCloudWorkspaceOwnerOrganization,
  type CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import {
  CloudRepositoryError,
  isCloudRepositoryError,
} from '@/lib/cloud/cloud-repository-errors';
import {
  CloudRepositoryWorkspaceError,
  createRepositoryWorkspace,
  isCloudRepositoryWorkspaceError,
} from '@/lib/cloud/cloud-repositories';
import { isCanonicalGitHubId } from '@/lib/github/cloud-connection-contracts';
import {
  GitHubCloudConnectionError,
  isGitHubCloudConnectionError,
} from '@/lib/github/cloud-connection-errors';
import { getGitHubCloudConnection } from '@/lib/github/cloud-connection';
import { prisma } from '@/lib/prisma';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { resolveCloudEntity } from '../../cloud-entity-identities';
import {
  CloudWriteClaimLostError,
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
} from '../../cloud-write-receipts';
import { type ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  cloudProjectKind,
  cloudSafeName,
  mapCloudReadError,
  resolveCloudOrganization,
} from './common';

const TOOL_NAME = 'project_create';
const NOT_FOUND_MESSAGE = 'This project could not be found.';
const UNAVAILABLE_MESSAGE = 'The project could not be created.';

function unavailable(keyedMutation = false): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, { keyedMutation });
}

function repositoryError(error: unknown, keyedMutation: boolean): ToolError {
  const repositoryError = isCloudRepositoryWorkspaceError(error)
    ? error.error
    : error;
  if (repositoryError instanceof CloudRepositoryError) {
    switch (repositoryError.code) {
      case 'cloud-repository-disabled':
        return toolError(
          'capability_missing',
          'Repository access is not available.',
        );
      case 'cloud-repository-request-invalid':
      case 'cloud-repository-url-invalid':
      case 'cloud-repository-name-invalid':
      case 'cloud-repository-manifest-invalid':
      case 'cloud-repository-manifest-unsupported':
      case 'cloud-repository-multi-repo-unsupported':
        return toolError(
          'invalid_argument',
          'The repository project request is invalid.',
        );
      case 'cloud-repository-not-found':
        return toolError('not_found', 'The selected repository was not found.');
      case 'cloud-repository-forbidden':
      case 'cloud-repository-read-only':
        return toolError(
          'organization_policy_denied',
          'GitHub did not allow access to the selected repository.',
        );
      case 'cloud-repository-archived':
      case 'cloud-repository-empty':
      case 'cloud-repository-owner-mismatch':
      case 'cloud-repository-not-installed':
      case 'cloud-repository-name-taken':
      case 'cloud-repository-idempotency-conflict':
      case 'cloud-repository-template-conflict':
      case 'cloud-repository-identity-changed':
      case 'cloud-repository-creation-uncertain':
        return toolError(
          'conflict',
          'The repository project could not be created with this request.',
        );
      case 'cloud-repository-provisioning-in-progress':
      case 'cloud-repository-provisioning-failed':
      case 'cloud-repository-not-ready':
      case 'cloud-repository-execution-unavailable':
        return unavailable(keyedMutation);
    }
  }
  if (repositoryError instanceof GitHubCloudConnectionError) {
    switch (repositoryError.code) {
      case 'github-cloud-installation-not-visible':
        return toolError(
          'not_found',
          'The selected GitHub installation was not found.',
        );
      case 'github-cloud-disconnected':
      case 'github-cloud-needs-reauth':
      case 'github-cloud-needs-install':
        return toolError(
          'capability_missing',
          'Connect GitHub before creating a repository project.',
        );
      case 'github-rate-limited':
        return toolError(
          'rate_limited',
          'GitHub rate limit reached. Try again later.',
        );
      case 'github-cloud-adoption-pending':
      case 'github-cloud-state-invalid':
      case 'github-cloud-operation-superseded':
      case 'github-unavailable':
        return unavailable(keyedMutation);
    }
  }
  return unavailable(keyedMutation);
}

function createError(error: unknown, keyedMutation = false): ToolError {
  if (error instanceof CloudBillingError) {
    return toolError(
      'insufficient_credits',
      'There are not enough credits to create this project.',
    );
  }
  if (error instanceof WorkOwnerRefusedError) {
    return toolError(
      'organization_policy_denied',
      'This organization does not allow this project write.',
    );
  }
  if (
    error instanceof CloudNotFoundError ||
    error instanceof CloudOwnerOrganizationNotFoundError
  ) {
    return toolError('not_found', NOT_FOUND_MESSAGE);
  }
  if (
    error instanceof CloudAccountProvisioningError ||
    error instanceof CloudWorkspaceProvisioningError ||
    error instanceof CoreApiError
  ) {
    return unavailable(keyedMutation);
  }
  if (
    error instanceof CloudRepositoryWorkspaceError ||
    isCloudRepositoryError(error) ||
    isGitHubCloudConnectionError(error)
  ) {
    return repositoryError(error, keyedMutation);
  }
  try {
    return mapCloudReadError(error, {
      notFound: NOT_FOUND_MESSAGE,
      unavailable: UNAVAILABLE_MESSAGE,
    });
  } catch {
    return unavailable(keyedMutation);
  }
}

function success(result: ProjectCreateResult): {
  ok: true;
  output: ProjectCreateResult;
  text: string;
} {
  return {
    ok: true,
    output: result,
    text: `Created project ${result.project.name}.`,
  };
}

function canonicalArguments(input: ProjectCreateInput) {
  return {
    organizationId: input.organizationId,
    name: input.name.trim(),
    ...(input.repositoryId === undefined
      ? {}
      : { repositoryId: input.repositoryId }),
  };
}

function storedResult(result: unknown, keyedMutation = true) {
  const parsed = projectCreateResultSchema.safeParse(result);
  return parsed.success
    ? success(parsed.data)
    : { ok: false as const, error: unavailable(keyedMutation) };
}

async function resolveOrganization(
  organizationId: string,
  context: ServerAuthorizedToolContext,
) {
  try {
    return await resolveCloudOrganization(context, organizationId, 'write');
  } catch (error) {
    return { ok: false as const, error: createError(error) };
  }
}

export async function prepareCloudProjectCreate(
  input: ProjectCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  if (input.name.trim().length === 0) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'A project name is required.'),
    };
  }
  if (input.baseBranch !== undefined) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Creating a project from a base branch is not supported yet.',
      ),
    };
  }
  const target = await resolveOrganization(input.organizationId, context);
  if (!target.ok) return target;
  if (input.repositoryId !== undefined && !target.organization.personal) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Repository projects can only be created in Personal.',
      ),
    };
  }
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'organization',
        displayName: safeDisplayName(target.organization.name),
      },
    ],
  };
}

async function resolveRepository(
  repositoryId: string,
  context: ServerAuthorizedToolContext,
): Promise<
  | {
      ok: true;
      installationId: string;
      providerRepoId: string;
    }
  | { ok: false; error: ToolError }
> {
  if (!context.openFeatureGates.has('cloud:git')) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Repository access is not available.',
      ),
    };
  }

  const connection = await getGitHubCloudConnection(context.user.id);
  if (connection.state !== 'ACTIVE') {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Connect GitHub before creating a repository project.',
      ),
    };
  }

  const targets = connection.targets.filter(
    (target) => target.state === 'ACTIVE',
  );
  for (const target of targets) {
    const entity = await resolveCloudEntity(context, {
      entityKind: 'REPOSITORY',
      parentNamespace: target.id,
      externalId: repositoryId,
    });
    if (entity === null) continue;
    if (
      !isCanonicalGitHubId(target.installationId) ||
      !isCanonicalGitHubId(entity.localId)
    ) {
      return { ok: false, error: unavailable() };
    }
    return {
      ok: true,
      installationId: target.installationId,
      providerRepoId: entity.localId,
    };
  }

  return {
    ok: false,
    error: toolError('not_found', 'The selected repository was not found.'),
  };
}

export async function reconcileCloudProjectCreate(
  input: ProjectCreateInput,
  context: ServerAuthorizedToolContext,
) {
  const target = await resolveOrganization(input.organizationId, context);
  if (!target.ok) return toolErrorResult(target.error);

  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null || row.status !== 'COMPLETED' || row.resultJson === null) {
    return null;
  }
  if (
    row.argumentsHash !== cloudWriteArgumentsHash(canonicalArguments(input))
  ) {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was already used for a different project request.',
      ),
    );
  }
  const outcome = storedResult(row.resultJson);
  return outcome.ok
    ? toolSuccessResult(outcome.output, outcome.text)
    : toolErrorResult(outcome.error);
}

export async function runCloudProjectCreate(
  input: ProjectCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<ProjectCreateResult>> {
  const target = await resolveOrganization(input.organizationId, context);
  if (!target.ok) return target;
  if (input.baseBranch !== undefined) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Creating a project from a base branch is not supported yet.',
      ),
    };
  }
  if (input.repositoryId !== undefined && !target.organization.personal) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Repository projects can only be created in Personal.',
      ),
    };
  }

  const name = input.name.trim();
  if (name.length === 0) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'A project name is required.'),
    };
  }

  const operationKey = input.idempotencyKey;
  const externalId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'workspace',
  });
  const requestId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'request',
  });

  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      argumentsHash: cloudWriteArgumentsHash(canonicalArguments(input)),
    });
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was already used for a different project request.',
        ),
      };
    }
    if (claim.kind === 'replay') return storedResult(claim.result);
    if (claim.kind === 'in_progress') {
      return {
        ok: false,
        error: toolError(
          'unavailable',
          'This request is still being processed. Retry with the same key shortly.',
          { keyedMutation: true },
        ),
      };
    }
    const claimToken = claim.claimToken;

    try {
      let repository: {
        installationId: string;
        providerRepoId: string;
      } | null = null;
      if (input.repositoryId !== undefined) {
        try {
          const resolvedRepository = await resolveRepository(
            input.repositoryId,
            context,
          );
          if (!resolvedRepository.ok) {
            await abandonCloudWriteReceipt(context, {
              toolName: TOOL_NAME,
              operationKey,
              claimToken,
            });
            return resolvedRepository;
          }
          repository = resolvedRepository;
        } catch (error) {
          await abandonCloudWriteReceipt(context, {
            toolName: TOOL_NAME,
            operationKey,
            claimToken,
          });
          return { ok: false, error: createError(error) };
        }
      }

      let workspace: CloudWorkspaceSummary;
      if (repository !== null) {
        const dbUser = await (context.db ?? prisma).user.findUnique({
          where: { id: context.user.id },
          select: {
            externalId: true,
            email: true,
            name: true,
            role: true,
            isAnonymous: true,
          },
        });
        if (dbUser === null || dbUser.externalId !== context.user.externalId) {
          await abandonCloudWriteReceipt(context, {
            toolName: TOOL_NAME,
            operationKey,
            claimToken,
          });
          return {
            ok: false,
            error: toolError('not_found', NOT_FOUND_MESSAGE),
          };
        }
        if (dbUser.isAnonymous) {
          await abandonCloudWriteReceipt(context, {
            toolName: TOOL_NAME,
            operationKey,
            claimToken,
          });
          return {
            ok: false,
            error: toolError(
              'capability_missing',
              'Repository access is not available for this account.',
            ),
          };
        }
        const created = await createRepositoryWorkspace(
          {
            id: context.user.id,
            externalId: dbUser.externalId,
            email: dbUser.email,
            name: dbUser.name,
            role: dbUser.role,
            isAnonymous: dbUser.isAnonymous,
          },
          {
            externalId,
            name,
            repository: {
              source: 'github-picker',
              installationId: repository.installationId,
              providerRepoId: repository.providerRepoId,
            },
            // Repository projects are Personal here; the guard above
            // refuses an organization target.
            ownerOrganizationId: null,
          },
        );
        if (created.disposition === 'pending') {
          // Another executor is still provisioning; keep the receipt open so a same-key retry resumes setup.
          return {
            ok: false,
            error: toolError(
              'unavailable',
              'The project repository is still being set up. Retry with the same key shortly.',
              { keyedMutation: true },
            ),
          };
        }
        workspace = created.workspace;
      } else {
        const ownerOrganizationId = target.organization.personal
          ? null
          : await resolveCloudWorkspaceOwnerOrganization(
              context.user.id,
              target.organization.externalId,
            );
        workspace = await createWorkspace(context.user.id, {
          name,
          externalId,
          ownerOrganizationId,
          eagerSandbox: false,
        });
      }

      const observedAt = new Date();
      const project = {
        projectId: workspace.externalId,
        organizationId: target.organization.externalId,
        remoteId: null,
        name: cloudSafeName(workspace.name, 'Untitled project', 160),
        status: 'active' as const,
        kind: cloudProjectKind(workspace.executionKind),
        observedAt: observedAt.toISOString(),
        source: 'live' as const,
      };
      const output: ProjectCreateResult = {
        project,
        receipt: {
          receiptId: requestId,
          operation: 'project_create',
          projectId: project.projectId,
          taskId: null,
          messageId: null,
          turnId: null,
          status: 'completed',
          createdAt: observedAt.toISOString(),
          observedAt: observedAt.toISOString(),
          error: null,
        },
        source: 'live',
        observationKind: 'authority',
        observedAt: observedAt.toISOString(),
        repliedAt: null,
      };
      const persisted = await completeCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
        result: output,
      });
      return storedResult(persisted);
    } catch (error) {
      if (error instanceof CloudWriteClaimLostError) {
        return { ok: false, error: unavailable(true) };
      }
      if (
        error instanceof CloudBillingError ||
        error instanceof WorkOwnerRefusedError ||
        error instanceof CloudOwnerOrganizationNotFoundError ||
        error instanceof CloudNotFoundError
      ) {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
        });
      }
      return { ok: false, error: createError(error, true) };
    }
  } catch (error) {
    return { ok: false, error: createError(error, true) };
  }
}

export { projectCreateInputSchema, projectCreateResultSchema };
