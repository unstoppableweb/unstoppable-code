import { assertNoSharedMultiRepoNameCollision } from './organization-project-names';
import {
  MEMBER_ORG_PROJECT_LIMIT,
  type CreateMemberOrgProjectRequest,
  type CreateMemberOrgProjectResponse,
} from '@canopy/protocol/org-projects';
import type { Prisma } from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import {
  createMemberCodeDefinition,
  createOrgCoworkDefinition,
} from './org-cowork-definition';
import { verifyRepositoryByName } from './repository-verification';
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

export async function createMemberOrgProject(
  actor: { id: number },
  organizationExternalId: string,
  request: CreateMemberOrgProjectRequest,
): Promise<CreateMemberOrgProjectResponse> {
  const name = validateOrgProjectName(request.name);
  if (
    request.creationKey !== undefined &&
    (typeof request.creationKey !== 'string' ||
      request.creationKey.length === 0 ||
      request.creationKey.length > 128)
  )
    throw new TrackedWorkspaceServiceError(
      400,
      'Invalid creation key',
      'invalid_request',
    );
  const creationPayload = JSON.stringify({
    kind: request.kind,
    name,
    privateMemory: request.privateMemory ?? false,
    repository:
      request.kind === 'CODE' && request.repository
        ? {
            host: request.repository.host,
            owner: request.repository.owner.trim().toLowerCase(),
            name: request.repository.name.trim().toLowerCase(),
          }
        : null,
  });
  if (
    request.privateMemory !== undefined &&
    typeof request.privateMemory !== 'boolean'
  ) {
    throw new TrackedWorkspaceServiceError(
      400,
      'privateMemory must be a boolean',
      'invalid_request',
    );
  }
  if (
    request.kind === 'CODE' &&
    request.repository !== null &&
    (request.repository.host !== 'github.com' ||
      request.repository.owner.trim().length === 0 ||
      request.repository.owner.length > 255 ||
      request.repository.name.trim().length === 0 ||
      request.repository.name.length > 255)
  ) {
    throw new TrackedWorkspaceServiceError(
      400,
      'Repository owner and name are invalid',
      'invalid_request',
    );
  }
  let repository: {
    providerRepoId: string | null;
    owner: string;
    name: string;
    defaultBranch: string | null;
    verified: boolean;
  } | null = null;
  if (request.kind === 'CODE' && request.repository) {
    const preflightMembership = await requireOrganizationMembership(
      actor,
      organizationExternalId,
    );
    const verifiedRepository = await verifyRepositoryByName(
      preflightMembership.organizationId,
      request.repository.owner.trim(),
      request.repository.name.trim(),
    );
    repository = {
      providerRepoId: verifiedRepository?.providerRepoId ?? null,
      owner: verifiedRepository?.owner ?? request.repository.owner.trim(),
      name: verifiedRepository?.name ?? request.repository.name.trim(),
      defaultBranch: verifiedRepository?.defaultBranch ?? null,
      verified: verifiedRepository !== null,
    };
  }

  return runSerializableWrite(async (tx) => {
    const membership = await requireOrganizationMembership(
      actor,
      organizationExternalId,
      tx,
    );
    if (request.creationKey !== undefined) {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${actor.id} FOR UPDATE`;
      const existing = await tx.trackedWorkspace.findFirst({
        where: {
          createdByUserId: actor.id,
          ownerOrganizationId: membership.organizationId,
          memberCreationKey: request.creationKey,
        },
        select: { id: true, externalId: true, memberCreationPayload: true },
      });
      if (existing) {
        if (existing.memberCreationPayload !== creationPayload)
          throw new TrackedWorkspaceServiceError(
            409,
            'Creation key payload changed',
            'conflict',
          );
        const access = await resolveTrackedWorkspaceAccess(
          actor,
          existing.externalId,
          'USE',
          tx,
        );
        if (!access.ok) throw trackedWorkspaceNotFound();
        return loadOrgProjectSummary(
          tx,
          existing.id,
          actor.id,
          access.capabilities.administer,
          access.capabilities.manageCloud,
        );
      }
    }

    if (request.kind === 'CODE' && repository) {
      const identityWhere: Prisma.TrackedWorkspaceRepositoryWhereInput = {
        provider: 'GITHUB',
        OR: [
          ...(repository.providerRepoId
            ? [{ providerRepoId: repository.providerRepoId }]
            : []),
          {
            ...(repository.providerRepoId ? { providerRepoId: null } : {}),
            host: { equals: 'github.com', mode: 'insensitive' },
            ownerLogin: { equals: repository.owner, mode: 'insensitive' },
            repoName: { equals: repository.name, mode: 'insensitive' },
          },
        ],
      };
      const organizationProject = await tx.trackedWorkspace.findFirst({
        where: {
          ownerOrganizationId: membership.organizationId,
          kind: 'CODE',
          visibility: 'ORGANIZATION',
          state: { not: 'DELETED' },
          repositories: { some: identityWhere },
        },
        select: { id: true },
      });
      if (organizationProject) {
        throw new TrackedWorkspaceServiceError(
          409,
          'The organization already has a project for this repository',
          'repository_project_exists',
        );
      }
      const memberProject = await tx.trackedWorkspace.findFirst({
        where: {
          ownerOrganizationId: membership.organizationId,
          createdByUserId: actor.id,
          kind: 'CODE',
          source: 'MEMBER',
          visibility: 'PRIVATE',
          state: { not: 'DELETED' },
          repositories: { some: identityWhere },
        },
        select: { id: true },
      });
      if (memberProject) {
        throw new TrackedWorkspaceServiceError(
          409,
          'You already created a project for this repository',
          'member_project_exists',
        );
      }
    }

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
      name,
    );
    const definition =
      request.kind === 'CODE'
        ? await createMemberCodeDefinition(tx, {
            organizationId: membership.organizationId,
            name,
            createdByUserId: actor.id,
            source: 'MEMBER',
            visibility: 'PRIVATE',
            privateMemory: request.privateMemory,
            repository,
          })
        : await createOrgCoworkDefinition(tx, {
            organizationId: membership.organizationId,
            name,
            purpose: 'project',
            createdByUserId: actor.id,
            source: 'MEMBER',
            visibility: 'PRIVATE',
            privateMemory: request.privateMemory,
          });
    if (request.creationKey !== undefined)
      await tx.trackedWorkspace.update({
        where: { id: definition.id },
        data: {
          memberCreationKey: request.creationKey,
          memberCreationPayload: creationPayload,
        },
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
      changedFields:
        request.kind === 'CODE'
          ? ['name', 'repositories', 'grants', 'visibility']
          : ['name', 'grants', 'visibility'],
    });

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
