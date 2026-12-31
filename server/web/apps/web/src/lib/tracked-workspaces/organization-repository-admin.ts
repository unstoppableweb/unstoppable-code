import { lockOrganizationRecommendations } from '@/lib/capability-setup/recommendation-lock';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { listOrganizationGitHubRepositories } from '@/lib/teams/github-repository-picker-service';
import type { OrganizationRole } from '@/lib/teams/types';
import type { Prisma } from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import { CANONICAL_GITHUB_REPOSITORY_ID } from './github-repository-id';
import {
  seedOrganizationProjects,
  type InstallationRepositoryPageLoader,
} from './organization-project-seeding';
import type {
  OrganizationRepositoriesRefreshResult,
  OrganizationRepositoryPage,
  OrganizationRepositoryProject,
  SetOrganizationRepositoryHiddenRequest,
  SetOrganizationRepositoryHiddenResult,
} from './organization-repository-admin-types';
import {
  getHiddenOrganizationRepository,
  hideOrganizationRepository,
  loadHiddenRepositoryIds,
  unhideOrganizationRepository,
} from './organization-seeding-store';
import { runSerializableWrite } from './serializable';
import {
  canManageCloud,
  isAdministratorRole,
} from './tracked-workspace-authorizer';
import { writeAudit } from './tracked-workspace-mutations';
import {
  loadOrgProjectDetail,
  requireOrganizationMembership,
} from './tracked-workspace-service';

const log = loggerFor('organization-repository-admin');

const CONFLICT_MESSAGE = 'Another change to this organization is in progress';

async function requireAdministrator(
  actor: { id: number },
  organizationExternalId: string,
  client?: Prisma.TransactionClient,
): Promise<{ organizationId: number; role: OrganizationRole }> {
  const membership = await requireOrganizationMembership(
    actor,
    organizationExternalId,
    client,
  );
  if (!isAdministratorRole(membership.role)) {
    throw trackedWorkspaceNotFound();
  }
  return membership;
}

function requireRepositoryId(providerRepoId: string): string {
  const trimmed = providerRepoId.trim();
  if (!CANONICAL_GITHUB_REPOSITORY_ID.test(trimmed)) {
    throw new TrackedWorkspaceServiceError(
      400,
      'Repository id is not a valid GitHub repository id',
      'invalid_request',
    );
  }
  return trimmed;
}

async function loadRepositoryProjects(
  organizationId: number,
  providerRepoIds: string[],
): Promise<Map<string, OrganizationRepositoryProject>> {
  if (providerRepoIds.length === 0) {
    return new Map();
  }
  const rows = await prisma.trackedWorkspaceRepository.findMany({
    where: {
      provider: 'GITHUB',
      providerRepoId: { in: providerRepoIds },
      trackedWorkspace: {
        ownerOrganizationId: organizationId,
        state: { not: 'DELETED' },
        visibility: 'ORGANIZATION',
      },
    },
    select: {
      providerRepoId: true,
      trackedWorkspace: {
        select: { externalId: true, name: true, state: true, source: true },
      },
    },
  });
  const projects = new Map<string, OrganizationRepositoryProject>();
  for (const row of rows) {
    if (row.providerRepoId === null) continue;
    projects.set(row.providerRepoId, {
      id: row.trackedWorkspace.externalId,
      name: row.trackedWorkspace.name,
      state: row.trackedWorkspace.state === 'ACTIVE' ? 'ACTIVE' : 'ARCHIVED',
      seeded: row.trackedWorkspace.source === 'SEEDED',
    });
  }
  return projects;
}

export async function listOrganizationRepositories(
  actor: { id: number },
  organizationExternalId: string,
  options: { cursor?: string; fresh?: boolean } = {},
): Promise<OrganizationRepositoryPage> {
  const membership = await requireAdministrator(actor, organizationExternalId);
  const page = await listOrganizationGitHubRepositories(
    actor,
    organizationExternalId,
    {
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options.fresh === true ? { fresh: true } : {}),
    },
  );
  const providerRepoIds = page.repositories.map((repository) =>
    String(repository.id),
  );
  const [hidden, projects] = await Promise.all([
    loadHiddenRepositoryIds(membership.organizationId),
    loadRepositoryProjects(membership.organizationId, providerRepoIds),
  ]);
  return {
    repositories: page.repositories.map((repository) => {
      const providerRepoId = String(repository.id);
      return {
        ...repository,
        hidden: hidden.has(providerRepoId),
        project: projects.get(providerRepoId) ?? null,
      };
    }),
    repositorySelection: page.repositorySelection,
    nextCursor: page.nextCursor,
  };
}

export async function refreshOrganizationProjectsFromGitHub(
  actor: { id: number },
  organizationExternalId: string,
  options: { loadRepositoryPage?: InstallationRepositoryPageLoader } = {},
): Promise<OrganizationRepositoriesRefreshResult> {
  const membership = await requireAdministrator(actor, organizationExternalId);
  const result = await seedOrganizationProjects(membership.organizationId, {
    trigger: 'admin-refresh',
    ...(options.loadRepositoryPage
      ? { loadRepositoryPage: options.loadRepositoryPage }
      : {}),
  });
  log.info('Administrator refreshed organization projects from GitHub', {
    organizationId: membership.organizationId,
    actorUserId: actor.id,
    ...result,
  });
  return result;
}

const SEEDED_PROJECT_WHERE = (
  organizationId: number,
  providerRepoId: string,
): Prisma.TrackedWorkspaceWhereInput => ({
  ownerType: 'ORGANIZATION',
  ownerOrganizationId: organizationId,
  source: 'SEEDED',
  repositories: { some: { provider: 'GITHUB', providerRepoId } },
});

async function archiveSeededProject(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: number;
    providerRepoId: string;
    hiddenAt: Date;
    actorUserId: number;
  },
): Promise<number | null> {
  const project = await tx.trackedWorkspace.findFirst({
    where: {
      ...SEEDED_PROJECT_WHERE(input.organizationId, input.providerRepoId),
      state: 'ACTIVE',
    },
    select: { id: true },
  });
  if (!project) {
    return null;
  }
  const { count } = await tx.trackedWorkspace.updateMany({
    where: { id: project.id, state: 'ACTIVE' },
    data: {
      state: 'ARCHIVED',
      archivedAt: input.hiddenAt,
      revision: { increment: 1 },
    },
  });
  if (count === 0) {
    return null;
  }
  await writeAudit(tx, {
    organizationId: input.organizationId,
    trackedWorkspaceId: project.id,
    actorUserId: input.actorUserId,
    eventType: 'LIFECYCLE_ARCHIVE',
    changedFields: ['state'],
  });
  return project.id;
}

async function restoreSeededProject(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: number;
    providerRepoId: string;
    hiddenAt: Date;
    actorUserId: number;
  },
): Promise<number | null> {
  const archivedByHide: Prisma.TrackedWorkspaceWhereInput = {
    state: 'ARCHIVED',
    archivedAt: input.hiddenAt,
  };
  const project = await tx.trackedWorkspace.findFirst({
    where: {
      ...SEEDED_PROJECT_WHERE(input.organizationId, input.providerRepoId),
      ...archivedByHide,
    },
    select: { id: true },
  });
  if (!project) {
    return null;
  }
  await lockOrganizationRecommendations(tx, input.organizationId, 'shared');
  const { count } = await tx.trackedWorkspace.updateMany({
    where: { id: project.id, ...archivedByHide },
    data: { state: 'ACTIVE', archivedAt: null, revision: { increment: 1 } },
  });
  if (count === 0) {
    return null;
  }
  await writeAudit(tx, {
    organizationId: input.organizationId,
    trackedWorkspaceId: project.id,
    actorUserId: input.actorUserId,
    eventType: 'LIFECYCLE_RESTORE',
    changedFields: ['state'],
  });
  return project.id;
}

export async function setOrganizationRepositoryHidden(
  actor: { id: number },
  organizationExternalId: string,
  providerRepoId: string,
  request: SetOrganizationRepositoryHiddenRequest,
): Promise<SetOrganizationRepositoryHiddenResult> {
  const result = await runSerializableWrite(async (tx) => {
    const membership = await requireAdministrator(
      actor,
      organizationExternalId,
      tx,
    );
    const repoId = requireRepositoryId(providerRepoId);
    const key = {
      organizationId: membership.organizationId,
      providerRepoId: repoId,
    };
    let changed = false;
    let projectId: number | null = null;
    if (request.hidden) {
      const hidden = await hideOrganizationRepository(
        {
          ...key,
          hiddenByUserId: actor.id,
          ownerLogin: request.owner ?? null,
          repoName: request.name ?? null,
        },
        tx,
      );
      changed = hidden.created;
      if (hidden.created) {
        projectId = await archiveSeededProject(tx, {
          ...key,
          hiddenAt: hidden.repository.hiddenAt,
          actorUserId: actor.id,
        });
      }
    } else {
      const hidden = await getHiddenOrganizationRepository(key, tx);
      if (hidden) {
        changed = await unhideOrganizationRepository(key, tx);
        projectId = await restoreSeededProject(tx, {
          ...key,
          hiddenAt: hidden.hiddenAt,
          actorUserId: actor.id,
        });
      }
    }
    return {
      organizationId: membership.organizationId,
      providerRepoId: repoId,
      hidden: request.hidden,
      changed,
      project:
        projectId === null
          ? null
          : await loadOrgProjectDetail(
              tx,
              projectId,
              actor.id,
              true,
              canManageCloud(membership.role),
            ),
    };
  }, CONFLICT_MESSAGE);
  if (result.changed) {
    log.info(
      result.hidden
        ? 'Administrator hid a repository from seeding'
        : 'Administrator unhid a repository',
      {
        organizationId: result.organizationId,
        actorUserId: actor.id,
        projectChanged: result.project !== null,
      },
    );
  }
  return {
    providerRepoId: result.providerRepoId,
    hidden: result.hidden,
    changed: result.changed,
    project: result.project,
  };
}
