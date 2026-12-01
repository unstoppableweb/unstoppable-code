import { assertNoSharedMultiRepoNameCollision } from './organization-project-names';
import { createHash } from 'node:crypto';
import {
  MEMBER_ORG_PROJECT_LIMIT,
  ORG_PROJECT_LIMITS,
  type CreateMemberMultiRepoOrgProjectRequest,
  type CreateMemberMultiRepoOrgProjectResponse,
  type UpdateMemberMultiRepoOrgProjectRequest,
  type UpdateMemberMultiRepoOrgProjectResponse,
} from '@canopy/protocol/org-projects';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import {
  LOCAL_WORKSPACE_ID_ERROR,
  isOpaqueLocalWorkspaceId,
} from './local-workspace-id';
import { runSerializableWrite } from './serializable';
import {
  validateOrgProjectName,
  writeAudit,
} from './tracked-workspace-mutations';
import { resolveTrackedWorkspaceAccess } from './tracked-workspace-authorizer';
import {
  loadOrgProjectSummary,
  requireOrganizationMembership,
} from './tracked-workspace-service';

/**
 * A member's private multi-repository organization project (CAN-3532).
 *
 * The desktop converts a member's Personal multi-repo project in place when
 * every repository in it belongs to one organization. This creates the
 * definition that project binds to, following the member-project model of
 * CAN-3453: created by the member, `source=MEMBER`, `visibility=PRIVATE`, a
 * self grant, and the per-member cap rather than the organization's shared
 * budget.
 *
 * The member never names a repository. They name, for each of their
 * checkouts, the organization project whose repository it is, and the
 * definition gets copies of those projects' repositories. Each project must
 * be one the member can use: an ACTIVE, organization-visible,
 * single-repository local code project of this organization. So a member can
 * only ever gather repositories the organization already holds, and never
 * attach another organization's repository or one the organization does not
 * have.
 *
 * Idempotent per member, organization and local workspace: a
 * `CREATE_DEFINITION` workspace operation is the receipt, so a retry returns
 * the same definition. A retry whose repositories changed updates them while
 * no device holds the definition.
 *
 * A member's Create new multi-repo project (CAN-3546) starts with no
 * repositories; its settings then add and remove them, and each change
 * replaces the definition's repositories through
 * {@link updateMemberMultiRepoOrgProjectRepositories} under the same rule.
 */

const IDEMPOTENCY_PREFIX = 'member-multi-repo:';

/** The repository columns copied from an organization project. */
const REPOSITORY_COPY_SELECT = {
  provider: true,
  host: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  defaultBranch: true,
  verificationState: true,
  verifiedAt: true,
  description: true,
  visibility: true,
  providerUpdatedAt: true,
} satisfies Prisma.TrackedWorkspaceRepositorySelect;

type CopiedRepository = Prisma.TrackedWorkspaceRepositoryGetPayload<{
  select: typeof REPOSITORY_COPY_SELECT;
}>;

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

function repositoryNotInOrganization(): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(
    409,
    "Every repository must be one of the organization's projects",
    'repository_mismatch',
  );
}

interface ValidatedRequest {
  privateMemory?: boolean;
  organizationId: string;
  name: string;
  localWorkspaceId: string;
  repositoryProjectIds: string[];
}

/**
 * Up to the per-create limit of project ids, possibly none: a project created
 * from Add project gets its repositories afterwards (CAN-3546). One copy per
 * project, in the local project's repository order.
 */
function validateRepositoryProjectIds(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length > ORG_PROJECT_LIMITS.repositoriesPerCreate ||
    !ids.every((id) => typeof id === 'string' && isUuid(id))
  ) {
    throw invalid(
      `repositoryProjectIds must list at most ${ORG_PROJECT_LIMITS.repositoriesPerCreate} project ids`,
    );
  }
  return [
    ...new Set(
      ids.flatMap((id): string[] =>
        typeof id === 'string' ? [id.toLowerCase()] : [],
      ),
    ),
  ];
}

function validate(
  request: CreateMemberMultiRepoOrgProjectRequest,
): ValidatedRequest {
  if (
    request.privateMemory !== undefined &&
    typeof request.privateMemory !== 'boolean'
  ) {
    throw invalid('privateMemory must be a boolean');
  }
  if (!isUuid(request.organizationId)) {
    throw invalid('organizationId must be a UUID');
  }
  if (!isOpaqueLocalWorkspaceId(request.localWorkspaceId)) {
    throw invalid(LOCAL_WORKSPACE_ID_ERROR);
  }
  return {
    privateMemory: request.privateMemory,
    organizationId: request.organizationId.toLowerCase(),
    name: validateOrgProjectName(request.name),
    localWorkspaceId: request.localWorkspaceId,
    repositoryProjectIds: validateRepositoryProjectIds(
      request.repositoryProjectIds,
    ),
  };
}

/** The repository of one organization project the member may gather. */
async function organizationRepository(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  organizationId: number,
  projectExternalId: string,
): Promise<CopiedRepository> {
  const access = await resolveTrackedWorkspaceAccess(
    actor,
    projectExternalId,
    'USE',
    tx,
  );
  if (
    !access.ok ||
    !access.capabilities.use ||
    access.workspace.ownerType !== 'ORGANIZATION' ||
    access.workspace.ownerOrganizationId !== organizationId ||
    access.workspace.state !== 'ACTIVE' ||
    access.workspace.kind !== 'CODE' ||
    access.workspace.purpose !== 'PROJECT' ||
    access.workspace.visibility !== 'ORGANIZATION'
  ) {
    throw repositoryNotInOrganization();
  }
  const definition = await tx.trackedWorkspace.findUnique({
    where: { id: access.workspace.id },
    select: {
      location: true,
      topology: true,
      repositories: { select: REPOSITORY_COPY_SELECT },
    },
  });
  const repository = definition?.repositories[0];
  if (
    !definition ||
    definition.location !== 'LOCAL' ||
    definition.topology !== 'SINGLE_REPO' ||
    definition.repositories.length !== 1 ||
    !repository ||
    repository.provider !== 'GITHUB'
  ) {
    throw repositoryNotInOrganization();
  }
  return repository;
}

function repositoryIdentity(repository: CopiedRepository): string {
  return repository.providerRepoId === null
    ? `${repository.host}/${repository.ownerLogin}/${repository.repoName}`.toLowerCase()
    : `${repository.provider}:${repository.providerRepoId}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The repositories of these organization projects, without duplicates. */
async function gatherRepositories(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  organizationId: number,
  repositoryProjectIds: readonly string[],
): Promise<{ gathered: CopiedRepository[]; requestDigest: string }> {
  const gathered: CopiedRepository[] = [];
  for (const projectId of repositoryProjectIds) {
    const repository = await organizationRepository(
      tx,
      actor,
      organizationId,
      projectId,
    );
    if (
      !gathered.some(
        (known) => repositoryIdentity(known) === repositoryIdentity(repository),
      )
    ) {
      gathered.push(repository);
    }
  }
  return {
    gathered,
    requestDigest: sha256(JSON.stringify(gathered.map(repositoryIdentity))),
  };
}

/** Replace a definition's repositories with these copies, in order. */
async function replaceRepositories(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
  gathered: readonly CopiedRepository[],
): Promise<void> {
  await tx.trackedWorkspaceRepository.deleteMany({
    where: { trackedWorkspaceId },
  });
  if (gathered.length > 0) {
    await tx.trackedWorkspaceRepository.createMany({
      data: gathered.map((repository, ordinal) => ({
        ...repository,
        ordinal,
        trackedWorkspaceId,
      })),
    });
  }
  await tx.trackedWorkspace.update({
    where: { id: trackedWorkspaceId },
    data: { revision: { increment: 1 } },
  });
}

export async function createMemberMultiRepoOrgProject(
  actor: { id: number },
  request: CreateMemberMultiRepoOrgProjectRequest,
): Promise<CreateMemberMultiRepoOrgProjectResponse> {
  const input = validate(request);
  const idempotencyKey = `${IDEMPOTENCY_PREFIX}${sha256(
    `${input.organizationId}:${input.localWorkspaceId}`,
  )}`;

  return runSerializableWrite(async (tx) => {
    const membership = await requireOrganizationMembership(
      actor,
      input.organizationId,
      tx,
    );

    const { gathered, requestDigest } = await gatherRepositories(
      tx,
      actor,
      membership.organizationId,
      input.repositoryProjectIds,
    );

    const receipt = await tx.workspaceOperation.findUnique({
      where: {
        actorUserId_idempotencyKey: { actorUserId: actor.id, idempotencyKey },
      },
      select: {
        id: true,
        requestDigest: true,
        trackedWorkspace: {
          select: {
            id: true,
            externalId: true,
            state: true,
            ownerOrganizationId: true,
          },
        },
      },
    });

    let definition: { id: number; externalId: string };
    const reusable =
      receipt !== null &&
      receipt.trackedWorkspace.state === 'ACTIVE' &&
      receipt.trackedWorkspace.ownerOrganizationId ===
        membership.organizationId;
    if (receipt !== null && reusable) {
      definition = receipt.trackedWorkspace;
      if (receipt.requestDigest !== requestDigest) {
        // The local project's repositories changed since the first attempt.
        // Only a definition no device holds may follow it.
        const held = await tx.workspaceInstance.count({
          where: {
            trackedWorkspaceId: definition.id,
            state: { not: 'DETACHED' },
          },
        });
        if (held > 0) {
          throw new TrackedWorkspaceServiceError(
            409,
            'This project is already set up with other repositories',
            'conflict',
          );
        }
        await replaceRepositories(tx, definition.id, gathered);
        await tx.workspaceOperation.update({
          where: { id: receipt.id },
          data: { requestDigest, revision: { increment: 1 } },
        });
        await writeAudit(tx, {
          organizationId: membership.organizationId,
          trackedWorkspaceId: definition.id,
          actorUserId: actor.id,
          eventType: 'DEFINITION_UPDATED',
          changedFields: ['repositories'],
        });
      }
    } else {
      const activeMemberProjects = await tx.trackedWorkspace.count({
        where: {
          ownerOrganizationId: membership.organizationId,
          createdByUserId: actor.id,
          source: 'MEMBER',
          state: { not: 'DELETED' },
        },
      });
      if (activeMemberProjects >= MEMBER_ORG_PROJECT_LIMIT) {
        throw new TrackedWorkspaceServiceError(
          409,
          `Member project limit of ${MEMBER_ORG_PROJECT_LIMIT} reached`,
          'member_project_limit',
        );
      }
      await assertNoSharedMultiRepoNameCollision(
        tx,
        membership.organizationId,
        input.name,
      );
      definition = await tx.trackedWorkspace.create({
        data: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: membership.organizationId,
          createdByUserId: actor.id,
          name: input.name,
          kind: 'CODE',
          location: 'LOCAL',
          topology: 'MULTI_REPO',
          layout: 'TREE',
          source: 'MEMBER',
          visibility: 'PRIVATE',
          purpose: 'PROJECT',
          privateMemory: input.privateMemory ?? false,
          repositories: {
            create: gathered.map((repository, ordinal) => ({
              ...repository,
              ordinal,
            })),
          },
        },
        select: { id: true, externalId: true },
      });
      await tx.trackedWorkspaceUserGrant.create({
        data: {
          trackedWorkspaceId: definition.id,
          organizationId: membership.organizationId,
          userId: actor.id,
          defaultListed: true,
          grantedByUserId: actor.id,
        },
      });
      await writeAudit(tx, {
        organizationId: membership.organizationId,
        trackedWorkspaceId: definition.id,
        actorUserId: actor.id,
        eventType: 'DEFINITION_CREATED',
        changedFields: ['name', 'repositories', 'grants', 'visibility'],
      });
      if (receipt === null) {
        await tx.workspaceOperation.create({
          data: {
            actorUserId: actor.id,
            trackedWorkspaceId: definition.id,
            type: 'CREATE_DEFINITION',
            idempotencyKey,
            requestDigest,
            fencingGeneration: 0,
            state: 'SUCCEEDED',
            leaseExpiresAt: null,
          },
        });
      } else {
        // The definition the receipt named was archived or deleted since
        // (ending membership archives private projects): start again.
        await tx.workspaceOperation.update({
          where: { id: receipt.id },
          data: {
            trackedWorkspaceId: definition.id,
            requestDigest,
            revision: { increment: 1 },
          },
        });
      }
    }

    const access = await resolveTrackedWorkspaceAccess(
      actor,
      definition.externalId,
      'USE',
      tx,
    );
    if (!access.ok) throw trackedWorkspaceNotFound();
    return loadOrgProjectSummary(
      tx,
      definition.id,
      actor.id,
      access.capabilities.administer,
      access.capabilities.manageCloud,
    );
  }, 'Another member project is being created');
}

/**
 * Replace the repositories of the caller's own member multi-repo project
 * (CAN-3546), after its local project gained or lost one in settings. Only
 * the member who created it may, while they are still a member of its
 * organization; anyone else gets a 404. Every id must name a project whose
 * repository the organization holds, exactly as on create, or nothing
 * changes (`409 repository_mismatch`). A device may hold the definition:
 * that device is the one whose local project changed. Sending the current
 * repositories again changes nothing.
 */
export async function updateMemberMultiRepoOrgProjectRepositories(
  actor: { id: number },
  projectId: string,
  request: UpdateMemberMultiRepoOrgProjectRequest,
): Promise<UpdateMemberMultiRepoOrgProjectResponse> {
  if (!isUuid(projectId)) throw trackedWorkspaceNotFound();
  const repositoryProjectIds = validateRepositoryProjectIds(
    request.repositoryProjectIds,
  );

  return runSerializableWrite(async (tx) => {
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      projectId.toLowerCase(),
      'USE',
      tx,
    );
    if (
      !access.ok ||
      !access.capabilities.use ||
      access.workspace.ownerType !== 'ORGANIZATION' ||
      access.workspace.ownerOrganizationId === null ||
      access.workspace.state !== 'ACTIVE' ||
      access.workspace.kind !== 'CODE' ||
      access.workspace.purpose !== 'PROJECT' ||
      access.workspace.source !== 'MEMBER' ||
      access.workspace.visibility !== 'PRIVATE' ||
      access.workspace.createdByUserId !== actor.id
    ) {
      throw trackedWorkspaceNotFound();
    }
    const definition = await tx.trackedWorkspace.findUnique({
      where: { id: access.workspace.id },
      select: {
        location: true,
        topology: true,
        ownerOrganization: { select: { externalId: true } },
        repositories: {
          select: REPOSITORY_COPY_SELECT,
          orderBy: { ordinal: 'asc' },
        },
      },
    });
    if (
      !definition ||
      definition.location !== 'LOCAL' ||
      definition.topology !== 'MULTI_REPO' ||
      !definition.ownerOrganization
    ) {
      throw trackedWorkspaceNotFound();
    }
    const organizationExternalId = definition.ownerOrganization.externalId;
    const membership = await requireOrganizationMembership(
      actor,
      organizationExternalId,
      tx,
    );

    const { gathered, requestDigest } = await gatherRepositories(
      tx,
      actor,
      membership.organizationId,
      repositoryProjectIds,
    );
    const currentDigest = sha256(
      JSON.stringify(definition.repositories.map(repositoryIdentity)),
    );
    if (currentDigest !== requestDigest) {
      await replaceRepositories(tx, access.workspace.id, gathered);
      // Keep the create receipt in step, so a create retried for the same
      // local project returns this definition instead of conflicting.
      await tx.workspaceOperation.updateMany({
        where: {
          trackedWorkspaceId: access.workspace.id,
          actorUserId: actor.id,
          type: 'CREATE_DEFINITION',
          idempotencyKey: { startsWith: IDEMPOTENCY_PREFIX },
        },
        data: { requestDigest, revision: { increment: 1 } },
      });
      await writeAudit(tx, {
        organizationId: membership.organizationId,
        trackedWorkspaceId: access.workspace.id,
        actorUserId: actor.id,
        eventType: 'DEFINITION_UPDATED',
        changedFields: ['repositories'],
      });
    }

    return loadOrgProjectSummary(
      tx,
      access.workspace.id,
      actor.id,
      access.capabilities.administer,
      access.capabilities.manageCloud,
    );
  }, 'Another change to this project is in progress');
}
