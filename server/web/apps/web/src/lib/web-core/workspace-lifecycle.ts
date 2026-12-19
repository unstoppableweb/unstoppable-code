// ---------------------------------------------------------------------------
// Web core workspace and worktree create and delete (CAN-4158 PR 2b).
//
// `core.workspace.create/delete` and `core.worktree.create/delete` over the
// cloud services the REST routes use. Every cloud id these commands claim
// (the project, worktree and first chat ids) and every operation id they
// answer is derived from the principal, the operation and its idempotency
// key, so a retry after a failure that was never stored replays the same
// cloud row instead of creating a second one. An id never authorizes
// anything: the cloud re-checks owner and project on every use.
//
// Delete is the REST `?mode=delete`: the item moves to the trash with its
// retention and stays restorable until it expires. Nothing here wakes a
// sandbox; the one exception is worktree creation itself, whose setup may
// wake the new worktree's own sandbox once, as the REST create does.
// ---------------------------------------------------------------------------

import 'server-only';
import { isExplicitWorktreeBaseBranch } from '@canopy/protocol/remote-control/shell';
import { createHash } from 'node:crypto';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION,
  CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  type CoreWorkspaceCreateParams,
  type CoreWorkspaceCreateResult,
  type CoreWorkspaceDeleteParams,
  type CoreWorkspaceDeleteResult,
  type CoreWorktreeCreateParams,
  type CoreWorktreeCreateResult,
  type CoreWorktreeDeleteParams,
  type CoreWorktreeDeleteResult,
} from '@canopy/protocol/canopy-core';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import type { CloudRepositoryCreateResult } from '@/lib/cloud/cloud-repositories';
import {
  CLOUD_WORKSPACE_NAME_MAX_LENGTH,
  parseCloudRepositoryCreateRequest,
  type CloudRepositoryCreateRequest,
  type CloudRepositoryErrorCode,
  type CloudWorkspaceExecutionKind,
  type CloudWorkspaceRepositoryDto,
} from '@/lib/cloud/cloud-repository-contracts';
import {
  CloudRepositoryError,
  isCloudRepositoryFailureRetryable,
  toCloudRepositoryErrorBody,
} from '@/lib/cloud/cloud-repository-errors';
import type { CloudRepositoryUser } from '@/lib/cloud/cloud-repository-run';
import { CloudRepositoryWorkspaceError } from '@/lib/cloud/cloud-repository-workspace-error';
import type {
  CloudWorkspaceSummary,
  OwnedRepositoryWorkspace,
} from '@/lib/cloud/cloud-service';
import type {
  CloudWorktreeCreateRequest,
  CloudWorktreeCreateResult,
  CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import type { CloudWorktreeFirstMessageInput } from '@/lib/cloud/cloud-worktree-first-message';
import type { CloudWorktreeFirstChatInput } from '@/lib/cloud/cloud-worktrees';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type { WorkspaceTemplateServiceError } from '@/lib/workspace-templates/workspace-template-core';
import type {
  seedCuratedBlueprintWorkspace,
  seedSharedWorkspaceTemplateWorkspace,
} from '@/lib/workspace-templates/workspace-template-service';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { webCoreIdentity } from '@/lib/web-core/identity';
import {
  defineWebCoreOperation,
  refuse,
  sandboxSleeping,
  WebCoreError,
} from '@/lib/web-core/operations';
import {
  cloudRefusal,
  DEFAULT_DEPS,
  keyed,
  notFound,
  notServed,
  readWorktreeOrNotFound,
  refuseUnservedWorktreeParams,
  write,
  type Namespace,
  type WebCoreWorkspaceCommandDeps,
} from '@/lib/web-core/workspace-commands';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';

const definitions = CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS;

/** The cloud writes and reads these commands use; injectable for tests. */
export interface WebCoreWorkspaceLifecycleDeps extends Pick<
  WebCoreWorkspaceCommandDeps,
  'readWorktree' | 'setWorktreeLifecycle' | 'withIdempotency'
> {
  readonly createCoworkWorkspace: (
    userId: number,
    input: {
      readonly name: string;
      readonly externalId: string;
      readonly ownerOrganizationId: number | null;
    },
  ) => Promise<CloudWorkspaceSummary>;
  /** The REST create's membership check: an organization's internal id. */
  readonly resolveOwnerOrganization: (
    userId: number,
    organizationExternalId: string,
  ) => Promise<number>;
  /** The REST first-project create; `workspace: null` once it has had one. */
  readonly provisionFirstWorkspace: (
    userId: number,
    name: string,
    ownerOrganizationId: number | null,
  ) => Promise<{ readonly workspace: CloudWorkspaceSummary | null }>;
  /** REST's project template seeds, called as its create route calls them. */
  readonly seedCuratedBlueprintWorkspace: typeof seedCuratedBlueprintWorkspace;
  readonly seedSharedWorkspaceTemplateWorkspace: typeof seedSharedWorkspaceTemplateWorkspace;
  readonly createRepositoryWorkspace: (
    user: CloudRepositoryUser,
    request: CloudRepositoryCreateRequest,
  ) => Promise<CloudRepositoryCreateResult>;
  readonly readRepositoryWorkspace: (
    userId: number,
    workspaceId: string,
  ) => Promise<OwnedRepositoryWorkspace>;
  /** The project row's name, aggregate revision and write time, read together. */
  readonly readWorkspaceStamp: (workspaceId: string) => Promise<{
    readonly name: string;
    readonly revision: number;
    readonly updatedAt: Date;
  }>;
  /**
   * Moves the caller's project, at `expectedRevision`, to the Trash
   * (`deleted`) or keeps it Archived (`archived`), in one transition.
   */
  readonly retainWorkspace: (
    userId: number,
    workspaceId: string,
    state: 'deleted' | 'archived',
    expectedRevision: number,
  ) => Promise<unknown>;
  /** The caller's project's kind; throws `CloudNotFoundError` when not theirs. */
  readonly readWorkspaceKind: (
    userId: number,
    workspaceId: string,
  ) => Promise<CloudWorkspaceExecutionKind>;
  /** The first chat it also creates stays out of every answer. */
  readonly createWorktree: (
    user: CloudRepositoryUser,
    workspaceId: string,
    request: CloudWorktreeCreateRequest,
    firstChat: CloudWorktreeFirstChatInput,
    firstMessage?: CloudWorktreeFirstMessageInput,
  ) => Promise<Pick<CloudWorktreeCreateResult, 'pending' | 'worktree'>>;
}

const DEFAULT_LIFECYCLE_DEPS: WebCoreWorkspaceLifecycleDeps = {
  ...DEFAULT_DEPS,
  // Loaded lazily: the cloud services bring the persistence layer.
  createCoworkWorkspace: async (userId, input) =>
    (
      await (
        await import('@/lib/cloud/cloud-service')
      ).createWorkspaceWithDisposition(userId, input)
    ).workspace,
  resolveOwnerOrganization: async (userId, organizationExternalId) =>
    (
      await import('@/lib/cloud/cloud-service')
    ).resolveCloudWorkspaceOwnerOrganization(userId, organizationExternalId),
  provisionFirstWorkspace: async (userId, name, ownerOrganizationId) =>
    (await import('@/lib/cloud/cloud-service')).provisionFirstWorkspace(
      userId,
      name,
      ownerOrganizationId,
    ),
  seedCuratedBlueprintWorkspace: async (...args) =>
    (
      await import('@/lib/workspace-templates/workspace-template-service')
    ).seedCuratedBlueprintWorkspace(...args),
  seedSharedWorkspaceTemplateWorkspace: async (...args) =>
    (
      await import('@/lib/workspace-templates/workspace-template-service')
    ).seedSharedWorkspaceTemplateWorkspace(...args),
  createRepositoryWorkspace: async (user, request) =>
    (await import('@/lib/cloud/cloud-repositories')).createRepositoryWorkspace(
      user,
      request,
    ),
  readRepositoryWorkspace: async (userId, workspaceId) =>
    (await import('@/lib/cloud/cloud-service')).getOwnedRepositoryWorkspace(
      userId,
      workspaceId,
    ),
  readWorkspaceStamp: async (workspaceId) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.cloudWorkspace.findUnique({
      where: { externalId: workspaceId },
      select: { name: true, revision: true, updatedAt: true },
    });
    if (row === null)
      throw refuse('internal', 'The project could not be read back.');
    return row;
  },
  retainWorkspace: async (userId, workspaceId, state, expectedRevision) =>
    (await import('@/lib/cloud/cloud-lifecycle-service')).setWorkspaceLifecycle(
      userId,
      workspaceId,
      state,
      { expectedRevision },
    ),
  readWorkspaceKind: async (userId, workspaceId) =>
    (
      await (
        await import('@/lib/cloud/cloud-service')
      ).getOwnedWorkspace(userId, workspaceId)
    ).executionKind,
  createWorktree: async (user, workspaceId, request, firstChat, firstMessage) =>
    (await import('@/lib/cloud/cloud-worktrees')).createCloudWorktree(
      user,
      workspaceId,
      request,
      firstChat,
      firstMessage,
    ),
};

/**
 * The cloud or operation id `purpose` names for this principal's keyed call,
 * shaped as a version-5 UUID so the cloud's id checks accept it.
 */
export function webCoreDerivedId(
  principalId: string,
  operation: string,
  key: string,
  purpose: string,
): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([principalId, operation, key, purpose]))
    .digest('hex');
  const variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function sameKey(retryAfterSeconds: number | null): {
  readonly kind: 'same_idempotency_key';
  readonly delayMs?: number;
} {
  return retryAfterSeconds === null
    ? { kind: 'same_idempotency_key' }
    : { kind: 'same_idempotency_key', delayMs: retryAfterSeconds * 1000 };
}

/** The repository create refusals that are not failed_precondition. */
const REPOSITORY_REFUSALS: Partial<
  Record<CloudRepositoryErrorCode, WebCoreError['payload']['kind']>
> = {
  'cloud-repository-request-invalid': 'invalid_argument',
  'cloud-repository-url-invalid': 'invalid_argument',
  'cloud-repository-name-invalid': 'invalid_argument',
  'cloud-repository-disabled': 'capability_unavailable',
  'cloud-repository-multi-repo-unsupported': 'capability_unavailable',
  'cloud-repository-idempotency-conflict': 'conflict',
  'cloud-repository-name-taken': 'already_exists',
  'cloud-repository-org-copy-exists': 'already_exists',
  'cloud-repository-member-project-limit': 'resource_exhausted',
  'cloud-repository-provisioning-in-progress': 'unavailable',
  'cloud-repository-execution-unavailable': 'unavailable',
  'cloud-repository-creation-uncertain': 'unavailable',
};

/**
 * A repository create's refusal as the catalog's typed error. Each keeps the
 * REST route's code as details.cloudCode and its allowlisted details (the
 * project a failed setup left, the member's existing copy, the repository a
 * refusal is about), which the browser's create branches on (CAN-6093).
 */
function repositoryRefusal(
  namespace: Namespace,
  error: CloudRepositoryError | GitHubCloudConnectionError,
  workspaceId?: string,
): WebCoreError {
  const body = toCloudRepositoryErrorBody(
    error,
    workspaceId === undefined ? undefined : { workspaceId },
  ).error;
  const details = { ...body.details, cloudCode: error.code };
  // A GitHub connection refusal is transient or needs the user to act.
  const kind =
    error instanceof CloudRepositoryError
      ? REPOSITORY_REFUSALS[error.code]
      : isCloudRepositoryFailureRetryable(error.code)
        ? 'unavailable'
        : undefined;
  switch (kind) {
    case undefined:
      return refuse('failed_precondition', error.message, {
        code: `${namespace}.invalidState`,
        details: { ...details, reason: 'cloud_refused' },
        retry: { kind: 'after_refresh', resource: namespace },
      });
    case 'unavailable':
      return refuse('unavailable', error.message, {
        details,
        retry: sameKey(
          error instanceof CloudRepositoryError
            ? error.retryAfterSeconds
            : null,
        ),
      });
    case 'conflict':
      return refuse('conflict', error.message, {
        details,
        retry: { kind: 'after_refresh', resource: namespace },
      });
    default:
      return refuse(kind, error.message, { details });
  }
}

/** A create body the route's parser refuses, under the route's code (CAN-6924). */
const worktreeParseRefusal = (error: CloudWorktreeError): WebCoreError =>
  refuse('invalid_argument', error.message, {
    details: { cloudCode: error.code },
  });

/**
 * The worktree create refusals the shared mapping does not answer. Each keeps
 * the REST route's code as details.cloudCode, which the browser's create
 * branches on as it does on the route's (CAN-6093).
 */
function worktreeCreateRefusal(error: CloudWorktreeError): WebCoreError | null {
  const details = { cloudCode: error.code };
  switch (error.code) {
    case 'cloud-worktree-disabled':
    case 'cloud-worktree-checkout-unsupported':
      return refuse('capability_unavailable', error.message, { details });
    case 'cloud-worktree-request-invalid':
    case 'cloud-worktree-branch-invalid':
      return refuse('invalid_argument', error.message, { details });
    case 'cloud-worktree-idempotency-conflict':
    case 'cloud-worktree-task-exists':
      return refuse('conflict', error.message, {
        details,
        retry: { kind: 'after_refresh', resource: 'core.worktree' },
      });
    case 'cloud-worktree-capacity':
      return refuse('resource_exhausted', error.message, {
        details,
        retry: sameKey(error.retryAfterSeconds),
      });
    case 'cloud-worktree-provisioning-in-progress':
      return refuse('unavailable', error.message, {
        details,
        retry: sameKey(error.retryAfterSeconds),
      });
    case 'cloud-worktree-wake-required':
      return sandboxSleeping('core.worktree', false, {
        cloudCode: error.code,
      });
    default:
      return null;
  }
}

/** A project template seed's refusal, as REST's create route answers it. */
function blueprintRefusal(
  namespace: Namespace,
  error: WorkspaceTemplateServiceError,
): WebCoreError {
  // REST shows these messages; a code keeps them past the page's generic
  // copy for an uncoded refusal (CAN-6924).
  if (error.status === 404)
    return refuse('not_found', error.message, {
      details: { cloudCode: 'workspace_template_not_found' },
    });
  // REST's "Refresh and try again": the template changed since it was read.
  if (error.status === 409)
    return refuse('conflict', error.message, {
      details: { cloudCode: 'workspace_template_share_changed' },
      retry: { kind: 'after_refresh', resource: `${namespace}.blueprint` },
    });
  // The stored template no longer validates; no retry can fix it.
  return refuse('failed_precondition', error.message, {
    code: `${namespace}.invalidState`,
    details: {
      reason: 'blueprint_invalid',
      cloudCode: 'workspace_template_invalid',
    },
    retry: { kind: 'never' },
  });
}

/** Prisma's unique constraint failure, read structurally as the services do. */
function isUniqueConstraintFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'P2002'
  );
}

/** A create's refusal as the catalog's typed error; anything else propagates. */
async function createRefusal(
  namespace: Namespace,
  error: unknown,
): Promise<WebCoreError> {
  if (error instanceof WebCoreError) return error;
  // REST answers these coded, so the page shows their copy (CAN-6924).
  if (error instanceof WorkOwnerRefusedError)
    return refuse('permission_denied', error.message, {
      details: { cloudCode: error.code },
    });
  if (error instanceof CloudRepositoryWorkspaceError)
    return repositoryRefusal(namespace, error.error, error.workspaceId);
  // A project id claim another request holds (CAN-6093): the service keeps
  // the unique failure rather than answering that row; never a second one.
  if (namespace === 'core.workspace' && isUniqueConstraintFailure(error))
    return refuse(
      'conflict',
      'This project id is already taken. Start the create again.',
      { retry: { kind: 'after_refresh', resource: namespace } },
    );
  if (
    error instanceof CloudRepositoryError ||
    error instanceof GitHubCloudConnectionError
  )
    return repositoryRefusal(namespace, error);
  if (
    error instanceof CloudNotFoundError ||
    error instanceof CloudLifecycleConflictError ||
    error instanceof CloudWorktreeError
  )
    return (
      (error instanceof CloudWorktreeError
        ? worktreeCreateRefusal(error)
        : null) ?? cloudRefusal(namespace, error)
    );
  // Only an unmapped error gets here, once the cloud services are loaded.
  const { CloudAccountProvisioningError, CloudOwnerOrganizationNotFoundError } =
    await import('@/lib/cloud/cloud-service');
  // REST's one 404 for an unknown, deleted or not-a-member organization.
  if (error instanceof CloudOwnerOrganizationNotFoundError)
    return refuse('not_found', error.message, {
      details: { cloudCode: error.code },
    });
  if (error instanceof CloudAccountProvisioningError)
    return refuse('unavailable', error.message, {
      details: { cloudCode: error.code },
      retry: sameKey(error.retryAfterSeconds),
    });
  const { WorkspaceTemplateServiceError } =
    await import('@/lib/workspace-templates/workspace-template-core');
  if (error instanceof WorkspaceTemplateServiceError)
    return blueprintRefusal(namespace, error);
  const { CloudBillingError, CloudOwnKeyLimitError } =
    await import('@/lib/cloud/cloud-billing');
  // The REST 402: nothing changes until the user adds funds.
  if (error instanceof CloudBillingError)
    return refuse('failed_precondition', error.message, {
      code: `${namespace}.invalidState`,
      details: {
        reason: 'insufficient_credits',
        cloudCode: error.code,
        ...(error instanceof CloudOwnKeyLimitError
          ? { resetsAt: error.resetsAt.toISOString() }
          : {}),
      },
      retry: { kind: 'after_refresh', resource: namespace },
    });
  if (namespace === 'core.worktree') {
    // The REST worktree create answers its first chat's refusals (the model,
    // its policy, routing) as the chats POST does; so does core.chat.create.
    const [{ translated }, { cloudChatCreateErrorResponse }] =
      await Promise.all([
        import('@/lib/web-core/chat'),
        import('@/lib/cloud/cloud-chat-create-error-response'),
      ]);
    try {
      return await translated(error, true, cloudChatCreateErrorResponse);
    } catch (refusal) {
      throw await withRouteCode(refusal, cloudChatCreateErrorResponse(error));
    }
  }
  throw error;
}

/**
 * `refusal` with the REST response's code as details.cloudCode, which the
 * translation from that response drops (CAN-6093); anything else unchanged.
 */
async function withRouteCode(
  refusal: unknown,
  response: Response | null,
): Promise<unknown> {
  if (!(refusal instanceof WebCoreError) || response === null) return refusal;
  const body: unknown = await response.json().catch(() => null);
  const error: unknown =
    typeof body === 'object' && body !== null
      ? Reflect.get(body, 'error')
      : null;
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  if (typeof code !== 'string') return refusal;
  const { details } = refusal.payload;
  return new WebCoreError({
    ...refusal.payload,
    details: {
      ...(typeof details === 'object' &&
      details !== null &&
      !Array.isArray(details)
        ? details
        : {}),
      cloudCode: code,
    },
  });
}

/** A finished command's receipt, under this call's derived operation id. */
/**
 * Who a worktree create acts for: a connection's session, or the person a
 * cloud run acts as (CAN-6780), which has no connection or request.
 */
export type WebCoreWorktreeActor = Pick<
  WebCoreSession,
  'principalId' | 'brandId' | 'user'
>;

function receipt<Kind extends string>(
  session: Pick<WebCoreSession, 'principalId' | 'brandId'>,
  kind: Kind,
  key: string,
): {
  readonly operationId: string;
  readonly kind: Kind;
  readonly status: 'completed';
  readonly authorityId: string;
} {
  return {
    operationId: webCoreDerivedId(session.principalId, kind, key, 'operation'),
    kind,
    status: 'completed',
    authorityId: webCoreIdentity(session.brandId).authorityId,
  };
}

/** Repository setup states as the create answer's operation reads them. */
const SETUP_STATES = {
  PENDING: 'running',
  READY: 'succeeded',
  FAILED: 'failed',
} as const;

async function createdWorkspace(
  deps: WebCoreWorkspaceLifecycleDeps,
  summary: CloudWorkspaceSummary,
  repository: CloudWorkspaceRepositoryDto | null,
): Promise<CoreWorkspaceCreateResult['workspace']> {
  // One read after setup, so a rename meanwhile comes with its own revision.
  const { name, revision, updatedAt } = await deps.readWorkspaceStamp(
    summary.externalId,
  );
  return {
    workspaceId: summary.externalId,
    name,
    kind:
      summary.executionKind !== 'REPOSITORY'
        ? 'cowork'
        : (repository?.children?.length ?? 0) > 0
          ? 'multi_repo'
          : 'single_repo',
    temporary: false,
    repositories:
      repository === null
        ? []
        : [
            {
              repoId: WORKSPACE_ROOT_REPO_ID,
              name: repository.repoName,
              remoteUrl: repository.htmlUrl,
              branch: repository.defaultBranch,
              // The default-branch commit setup read; none before it is READY.
              headSha:
                repository.provisioning.state === 'READY'
                  ? repository.manifest.commitSha
                  : null,
            },
          ],
    // The project's settings are checked against its aggregate revision.
    settingsRevision: revision,
    revision,
    createdAt: new Date(summary.createdAtMs).toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

/** The one source served: a single GitHub repository by its URL. */
function repositoryRequest(
  params: CoreWorkspaceCreateParams,
  name: string,
  externalId: string,
  ownerOrganizationId: string | null,
): CloudRepositoryCreateRequest {
  const { source } = params;
  const [repository, ...more] =
    source.kind === 'remote_repositories' ? source.repositories : [];
  if (
    source.kind !== 'remote_repositories' ||
    source.workspaceKind !== 'single_repo' ||
    repository === undefined ||
    more.length > 0 ||
    repository.defaultBranch !== null
  )
    throw refuse(
      'capability_unavailable',
      'This core creates only empty Cowork projects and single GitHub repository projects on their default branch.',
    );
  // The REST route's own validation, so both surfaces accept the same URLs.
  const parsed = parseCloudRepositoryCreateRequest({
    externalId,
    name,
    repository: { source: 'github-url', url: repository.remoteUrl },
    ownerOrganizationId,
  });
  if (!parsed.ok)
    throw refuse(
      'invalid_argument',
      new CloudRepositoryError(parsed.code).message,
      { details: { cloudCode: parsed.code } },
    );
  return parsed.request;
}

/**
 * The create's owner organization as REST reads it (CAN-3458): absent is
 * personal; anything else must be a UUID, compared lowercased. Guests, whom
 * REST refuses an owner, never reach the web core.
 */
function webCoreOwnerExternalId(
  params: CoreWorkspaceCreateParams,
): string | null {
  const value = params.ownerOrganizationId;
  if (value === undefined) return null;
  if (!isUuid(value))
    throw refuse('invalid_argument', 'ownerOrganizationId must be a UUID');
  return value.toLowerCase();
}

/**
 * The create's project id claim (revision 2, CAN-6093) as REST reads
 * `externalId`: a UUID, lowercased. Absent, the id is derived from the key.
 * The first-project create is idempotent per account and takes none.
 */
function webCoreWorkspaceClaim(
  params: CoreWorkspaceCreateParams,
): string | null {
  const { workspaceId } = params;
  if (workspaceId === undefined) return null;
  if (params.revision !== CORE_WORKSPACE_CREATE_SCHEMA_REVISION)
    throw refuse(
      'invalid_argument',
      `workspaceId needs revision ${CORE_WORKSPACE_CREATE_SCHEMA_REVISION}.`,
    );
  if (params.firstWorkspaceOnly === true)
    throw refuse(
      'invalid_argument',
      'The first-project create takes no workspaceId.',
    );
  if (!isUuid(workspaceId))
    throw refuse('invalid_argument', 'workspaceId must be a UUID');
  return workspaceId.toLowerCase();
}

/**
 * The create's project template seed as REST reads it (CAN-6111): the id and
 * its pinned hash together, absent kind curated. REST ignores the fields on a
 * repository create and a kind without a template; no client sends either,
 * so both are refused here rather than dropped.
 */
function webCoreBlueprint(
  params: CoreWorkspaceCreateParams,
  cowork: boolean,
): {
  readonly seed: 'curated' | 'shared';
  readonly externalId: string;
  readonly contentHash: string;
} | null {
  const {
    blueprintExternalId: externalId,
    blueprintContentHash: contentHash,
    blueprintSeed: seed,
  } = params;
  if (externalId === undefined && contentHash === undefined) {
    if (seed !== undefined)
      throw refuse(
        'invalid_argument',
        'blueprintSeed needs blueprintExternalId and blueprintContentHash',
      );
    return null;
  }
  if (externalId === undefined || contentHash === undefined)
    throw refuse(
      'invalid_argument',
      'blueprintExternalId and blueprintContentHash must be provided together',
    );
  if (!cowork)
    throw refuse(
      'invalid_argument',
      'Only a Cowork project is created from a project template.',
    );
  return { seed: seed ?? 'curated', externalId, contentHash };
}

/** The owner's internal id after REST's membership check; null is personal. */
export async function resolveWebCoreOwner(
  deps: Pick<WebCoreWorkspaceLifecycleDeps, 'resolveOwnerOrganization'>,
  session: WebCoreSession,
  ownerExternalId: string | null,
): Promise<number | null> {
  return ownerExternalId === null
    ? null
    : deps.resolveOwnerOrganization(session.user.id, ownerExternalId);
}

export async function createWebCoreWorkspace(
  session: WebCoreSession,
  params: CoreWorkspaceCreateParams,
  deps: WebCoreWorkspaceLifecycleDeps = DEFAULT_LIFECYCLE_DEPS,
): Promise<CoreWorkspaceCreateResult> {
  if (params.temporary) throw notServed(['temporary workspaces']);
  // This core advertises revision 2: revision 3's creation token (CAN-9912)
  // is the desktop's, refused here before any key or effect.
  const tokenFields = [
    ...(params.revision === CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION
      ? ['revision 3']
      : []),
    ...(params.creationToken !== undefined ? ['creationToken'] : []),
  ];
  if (tokenFields.length > 0) throw notServed(tokenFields);
  const name = params.name.trim();
  if (name.length === 0 || name.length > CLOUD_WORKSPACE_NAME_MAX_LENGTH)
    throw refuse(
      'invalid_argument',
      `Name the project in 1 to ${CLOUD_WORKSPACE_NAME_MAX_LENGTH} characters.`,
    );
  const id = (purpose: string): string =>
    webCoreDerivedId(
      session.principalId,
      'core.workspace.create',
      params._meta.idempotencyKey,
      purpose,
    );
  const cowork =
    params.source.kind === 'empty' && params.source.workspaceKind === 'cowork';
  // REST takes the first-project flag only on its Cowork create.
  const firstOnly = params.firstWorkspaceOnly === true;
  if (firstOnly && !cowork)
    throw refuse(
      'invalid_argument',
      'Only a Cowork project can be the first project.',
    );
  const blueprint = webCoreBlueprint(params, cowork);
  const ownerExternalId = webCoreOwnerExternalId(params);
  const workspaceId = webCoreWorkspaceClaim(params) ?? id('workspace');
  const request = cowork
    ? null
    : repositoryRequest(params, name, workspaceId, ownerExternalId);
  const operation = (
    state: (typeof SETUP_STATES)[keyof typeof SETUP_STATES],
  ): CoreWorkspaceCreateResult['operation'] => ({
    operationId: id('operation'),
    state,
  });
  return keyed(
    deps,
    session,
    {
      name: 'core.workspace.create',
      result: definitions['core.workspace.create'].result,
    },
    params,
    async () => {
      try {
        // Once, before the branches, as REST resolves it.
        const ownerOrganizationId = await resolveWebCoreOwner(
          deps,
          session,
          ownerExternalId,
        );
        // A template wins over the first-project flag, as on REST.
        if (blueprint !== null) {
          const seed =
            blueprint.seed === 'shared'
              ? deps.seedSharedWorkspaceTemplateWorkspace
              : deps.seedCuratedBlueprintWorkspace;
          const seeded = await seed(
            session.user,
            blueprint.externalId,
            blueprint.contentHash,
            name,
            workspaceId,
            ownerOrganizationId,
          );
          return {
            workspace: await createdWorkspace(deps, seeded.workspace, null),
            operation: null,
            unresolvedRefs: seeded.unresolvedRefs,
          };
        }
        if (firstOnly) {
          const { workspace } = await deps.provisionFirstWorkspace(
            session.user.id,
            name,
            ownerOrganizationId,
          );
          return {
            workspace:
              workspace === null
                ? null
                : await createdWorkspace(deps, workspace, null),
            operation: null,
          };
        }
        if (request === null) {
          const summary = await deps.createCoworkWorkspace(session.user.id, {
            name,
            externalId: workspaceId,
            ownerOrganizationId,
          });
          return {
            workspace: await createdWorkspace(deps, summary, null),
            operation: null,
          };
        }
        try {
          const created = await deps.createRepositoryWorkspace(
            session.user,
            request,
          );
          return {
            workspace: await createdWorkspace(
              deps,
              created.workspace,
              created.repository,
            ),
            operation:
              created.disposition === 'pending' ? operation('running') : null,
          };
        } catch (error) {
          if (!(error instanceof CloudRepositoryWorkspaceError)) throw error;
          // Accepted work whose setup failed after the project row exists:
          // a stored answer, its setup state readable by core.operation.get.
          const read = await deps.readRepositoryWorkspace(
            session.user.id,
            error.workspaceId,
          );
          // Setup that did not reach FAILED can still finish: answer the
          // refusal unstored, so a retry with the key resumes it.
          if (read.repository?.provisioning.state !== 'FAILED') throw error;
          return {
            workspace: await createdWorkspace(
              deps,
              read.workspace,
              read.repository,
            ),
            operation: operation('failed'),
          };
        }
      } catch (error) {
        throw await createRefusal('core.workspace', error);
      }
    },
  );
}

export async function deleteWebCoreWorkspace(
  session: WebCoreSession,
  params: CoreWorkspaceDeleteParams,
  deps: WebCoreWorkspaceLifecycleDeps = DEFAULT_LIFECYCLE_DEPS,
): Promise<CoreWorkspaceDeleteResult> {
  if (params.deleteRemoteBranches) throw notServed(['deleteRemoteBranches']);
  // Archive keeps the project Archived (no expiry) in the same one transition
  // a delete makes to the Trash (CAN-6109).
  const state = params.mode === 'archive' ? 'archived' : 'deleted';
  // REST's trash gate on the same mode.
  if (state === 'deleted' && session.user.isAnonymous)
    throw refuse('unauthenticated', 'Log in to move a project to the Trash.');
  return keyed(
    deps,
    session,
    {
      name: 'core.workspace.delete',
      result: definitions['core.workspace.delete'].result,
    },
    params,
    async () => {
      await write('core.workspace', () =>
        deps.retainWorkspace(
          session.user.id,
          params.workspaceId,
          state,
          params.expectedRevision,
        ),
      );
      return {
        ...receipt(
          session,
          'core.workspace.delete',
          params._meta.idempotencyKey,
        ),
        workspaceId: params.workspaceId,
      };
    },
  );
}

function worktreeReceipt(
  session: WebCoreWorktreeActor,
  key: string,
  worktree: CloudWorktreeSummaryDto,
  status: CoreWorktreeCreateResult['status'],
): CoreWorktreeCreateResult {
  const branchName = worktree.repositories[0]?.branchName;
  return {
    ...receipt(session, 'core.worktree.create', key),
    status,
    workspaceId: worktree.workspaceId,
    worktreeId: worktree.externalId,
    ...(branchName ? { branchName } : {}),
    setupPhase: worktree.state === 'READY' ? 'git-ready' : 'git-pending',
  };
}

export async function createWebCoreWorktree(
  session: WebCoreWorktreeActor,
  params: CoreWorktreeCreateParams,
  deps: WebCoreWorkspaceLifecycleDeps = DEFAULT_LIFECYCLE_DEPS,
): Promise<CoreWorktreeCreateResult> {
  const {
    workspaceId,
    branch,
    existingBranch,
    baseWorktreeId,
    baseBranch,
    baseHeadSha,
    targetId,
    _meta,
    worktreeId: claimedWorktreeId,
    sidebarItemGroupId,
    firstChat,
    firstMessage,
    ...selectors
  } = params;
  // What the web's REST create sends is served (CAN-6114): a new branch from
  // an optional base, no exact head (the catalog leaves baseHeadSha
  // unconstrained) or worker. A cloud run's create-worktree step (CAN-6780)
  // also checks out an existing branch, or branches from another worktree's
  // branch.
  const unserved = [
    ...Object.keys(selectors),
    ...(baseBranch !== undefined && isExplicitWorktreeBaseBranch(baseBranch)
      ? ['baseBranch']
      : []),
    ...(baseHeadSha == null ? [] : ['baseHeadSha']),
    ...(targetId == null ? [] : ['targetId']),
  ];
  if (unserved.length > 0) throw notServed(unserved);
  if (!isUuid(workspaceId)) throw notFound('core.worktree');
  const project = canonicalizeUuid(workspaceId);
  const key = _meta.idempotencyKey;
  const id = (purpose: string): string =>
    webCoreDerivedId(session.principalId, 'core.worktree.create', key, purpose);
  // The REST route's own parser, so both surfaces accept the same create.
  // The session's brand is the request's, as the REST route reads it.
  // Loaded lazily: the route module brings the cloud services.
  const { parseCloudWorktreeCreateBody } =
    await import('@/lib/cloud/cloud-worktree-route');
  const createBody = (base: string | undefined) => ({
    externalId: claimedWorktreeId ?? id('worktree'),
    checkout:
      existingBranch === undefined
        ? {
            kind: 'new-branch',
            ...(branch === undefined ? {} : { branchName: branch }),
            ...(base === undefined ? {} : { baseBranch: base }),
          }
        : { kind: 'existing-branch', branchName: existingBranch },
    chatId: firstChat?.chatId ?? id('chat'),
    ...(sidebarItemGroupId === undefined ? {} : { sidebarItemGroupId }),
    ...(firstChat?.model === undefined
      ? {}
      : { modelDefinitionId: firstChat.model }),
    ...(firstChat?.modelSelectionMode === undefined
      ? {}
      : { modelSelectionMode: 'AUTO' }),
    ...(firstChat?.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: firstChat.thinkingLevel }),
    ...(firstChat?.fastMode === undefined
      ? {}
      : { fastMode: firstChat.fastMode }),
    ...(firstChat?.pluginSelections === undefined
      ? {}
      : { pluginSelections: firstChat.pluginSelections }),
    ...(firstMessage === undefined ? {} : { firstMessage }),
  });
  // Checked before the key is used; a base worktree's branch is read once
  // the key has had its chance to replay (below).
  const parsed = parseCloudWorktreeCreateBody(
    createBody(baseBranch),
    session.brandId,
  );
  if (!parsed.ok) throw worktreeParseRefusal(parsed.error);
  const { request: plainRequest, chatDefaults } = parsed;
  /**
   * The create with another worktree's branch as its base, as its root
   * repository has it: the new branch starts from it on the project's
   * origin. Read inside the keyed effect, so a retry of a create that
   * succeeded replays even once the base worktree is gone.
   */
  async function requestWithBase(): Promise<typeof plainRequest> {
    if (baseWorktreeId === undefined) return plainRequest;
    const read = await deps.readWorktree(session.user.id, baseWorktreeId);
    const rootBranch = read?.summary.repositories[0]?.branchName;
    if (
      read === null ||
      rootBranch === undefined ||
      !isUuid(read.summary.workspaceId) ||
      canonicalizeUuid(read.summary.workspaceId) !== project
    )
      throw notFound('core.worktree');
    const based = parseCloudWorktreeCreateBody(
      createBody(rootBranch),
      session.brandId,
    );
    if (!based.ok) throw worktreeParseRefusal(based.error);
    return based.request;
  }
  return keyed(
    deps,
    session,
    {
      name: 'core.worktree.create',
      result: definitions['core.worktree.create'].result,
    },
    params,
    async () => {
      try {
        // The cloud refuses a Cowork project with the code an unfinished
        // repository setup gets; name it on its own.
        if (
          (await deps.readWorkspaceKind(session.user.id, project)) === 'COWORK'
        )
          throw refuse(
            'failed_precondition',
            'A Cowork project has no worktrees.',
            {
              code: 'core.worktree.invalidState',
              details: { reason: 'cowork_project' },
            },
          );
        const request = await requestWithBase();
        const worktreeId = request.externalId;
        let created: Awaited<ReturnType<typeof deps.createWorktree>>;
        try {
          created = await deps.createWorktree(
            session.user,
            project,
            request,
            chatDefaults,
            parsed.firstMessage,
          );
        } catch (error) {
          if (
            !(error instanceof CloudWorktreeError) ||
            error.code !== 'cloud-worktree-provisioning-failed'
          )
            throw error;
          // Accepted work whose setup failed after its row exists: stored,
          // and core.operation.get reads the failure from the row.
          const read = await deps.readWorktree(session.user.id, worktreeId);
          if (read === null) throw error;
          return worktreeReceipt(session, key, read.summary, 'failed');
        }
        const { worktree, pending } = created;
        return worktreeReceipt(
          session,
          key,
          worktree,
          worktree.state === 'FAILED'
            ? 'failed'
            : pending
              ? 'running'
              : 'completed',
        );
      } catch (error) {
        throw await createRefusal('core.worktree', error);
      }
    },
  );
}

export async function deleteWebCoreWorktree(
  session: WebCoreSession,
  params: CoreWorktreeDeleteParams,
  deps: WebCoreWorkspaceLifecycleDeps = DEFAULT_LIFECYCLE_DEPS,
): Promise<CoreWorktreeDeleteResult> {
  // Cancelling an unfinished setup stays the user's own choice in the cloud.
  if (params.force) throw notServed(['force']);
  refuseUnservedWorktreeParams(session, params);
  return keyed(
    deps,
    session,
    {
      name: 'core.worktree.delete',
      result: definitions['core.worktree.delete'].result,
    },
    params,
    async () => {
      const before = await readWorktreeOrNotFound(
        deps,
        session,
        params.worktreeId,
      );
      // An active worktree is refused archive-first: core.worktree.archive.
      await write('core.worktree', () =>
        deps.setWorktreeLifecycle(session.user.id, params.worktreeId, {
          state: 'deleted',
          expectedRevision: before.summary.lifecycleRevision,
          expectedAggregateRevision: params.expectedRevision,
        }),
      );
      return {
        ...receipt(
          session,
          'core.worktree.delete',
          params._meta.idempotencyKey,
        ),
        workspaceId: before.summary.workspaceId,
        worktreeId: params.worktreeId,
      };
    },
  );
}

export const WEB_CORE_WORKSPACE_LIFECYCLE_OPERATIONS = {
  'core.workspace.create': defineWebCoreOperation(
    'core.workspace.create',
    definitions['core.workspace.create'],
    ({ session, params }) => createWebCoreWorkspace(session, params),
  ),
  'core.workspace.delete': defineWebCoreOperation(
    'core.workspace.delete',
    definitions['core.workspace.delete'],
    ({ session, params }) => deleteWebCoreWorkspace(session, params),
  ),
  'core.worktree.create': defineWebCoreOperation(
    'core.worktree.create',
    definitions['core.worktree.create'],
    ({ session, params }) => createWebCoreWorktree(session, params),
    // Hidden while Cloud Git is off, as REST hides it.
    isCloudGitEnabled,
  ),
  'core.worktree.delete': defineWebCoreOperation(
    'core.worktree.delete',
    definitions['core.worktree.delete'],
    ({ session, params }) => deleteWebCoreWorktree(session, params),
  ),
};
