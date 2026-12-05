import { lockOrganizationRecommendations } from '@/lib/capability-setup/recommendation-lock';
import { createHash } from 'node:crypto';
import {
  parseCreateSharedMultiRepoOrgProjectRequest,
  SHARED_MULTI_REPO_LIMIT,
  type CreateSharedMultiRepoOrgProjectRequest,
  type CreateSharedMultiRepoOrgProjectResponse,
} from '@canopy/protocol/org-projects';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import { runSerializableWrite } from './serializable';
import { resolveTrackedWorkspaceAccess } from './tracked-workspace-authorizer';
import {
  loadOrgProjectSummary,
  requireOrganizationMembership,
} from './tracked-workspace-service';
import {
  validateOrgProjectName,
  writeAudit,
  type RepositoryVerifier,
} from './tracked-workspace-mutations';
import {
  verifyRepositoryInInstallation,
  verifyRepositoryByName,
} from './repository-verification';
import { assertOrganizationProjectNameAvailable } from './organization-project-names';

const REPOSITORY_SELECT = {
  provider: true,
  host: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  defaultBranch: true,
  verificationState: true,
  ordinal: true,
} satisfies Prisma.TrackedWorkspaceRepositorySelect;
type Repository = Prisma.TrackedWorkspaceRepositoryGetPayload<{
  select: typeof REPOSITORY_SELECT;
}>;

export interface SharedMultiRepoCreationOptions {
  /** Trusted composition/tests only; URLs are never authorization inputs. */
  verifyRepository?: RepositoryVerifier;
  verifyByName?: typeof verifyRepositoryByName;
  /** Recovery replays remain available while growth is disabled. */
  allowCreation?: boolean;
}

function refuse(
  code:
    | 'repository_mismatch'
    | 'stale_selection'
    | 'creation_key_conflict'
    | 'creation_retired'
    | 'creation_unconfirmed',
  message: string,
): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(
    code === 'creation_unconfirmed' ? 503 : 409,
    message,
    code,
  );
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Host-scoped immutable id; coordinates only for legacy held definitions. */
function identity(repository: Repository): string {
  return `GITHUB:${repository.host.toLowerCase()}:${repository.providerRepoId ?? `${repository.ownerLogin}/${repository.repoName}`.toLowerCase()}`;
}

async function requireActor(
  tx: Prisma.TransactionClient,
  actor: { id: number },
): Promise<void> {
  const account = await tx.user.findUnique({
    where: { id: actor.id },
    select: { status: true, isAnonymous: true, isServiceAccount: true },
  });
  if (
    !account ||
    account.status !== 'ACTIVE' ||
    account.isAnonymous ||
    account.isServiceAccount
  )
    throw trackedWorkspaceNotFound();
}

async function requireCreation(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  organizationId: string,
): Promise<number> {
  await requireActor(tx, actor);
  const membership = await requireOrganizationMembership(
    actor,
    organizationId,
    tx,
  );
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN') {
    throw new TrackedWorkspaceServiceError(
      403,
      'Organization administrator permission is required',
      'forbidden',
    );
  }
  return membership.organizationId;
}

async function replay(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  input: CreateSharedMultiRepoOrgProjectRequest,
  key: string,
  digest: string,
): Promise<CreateSharedMultiRepoOrgProjectResponse | null> {
  const receipt = await tx.sharedMultiRepoCreationReceipt.findUnique({
    where: {
      actorUserId_idempotencyKey: {
        actorUserId: actor.id,
        idempotencyKey: key,
      },
    },
  });
  if (!receipt) return null;
  await requireActor(tx, actor);
  await requireOrganizationMembership(actor, input.organizationId, tx);
  if (receipt.requestDigest !== digest)
    throw refuse(
      'creation_key_conflict',
      'This creation key was submitted with a different request',
    );
  const destination = await tx.trackedWorkspace.findUnique({
    where: { externalId: receipt.projectExternalId },
    select: { id: true, state: true },
  });
  if (!destination || destination.state === 'DELETED')
    throw refuse(
      'creation_retired',
      'The project created by this request has been retired',
    );
  const access = await resolveTrackedWorkspaceAccess(
    actor,
    receipt.projectExternalId,
    'READ_ACTIVITY',
    tx,
  );
  if (!access.ok) throw trackedWorkspaceNotFound();
  if (destination.state !== 'ACTIVE')
    throw refuse(
      'creation_retired',
      'The project created by this request has been retired',
    );
  return {
    creationKey: input.creationKey,
    project: await loadOrgProjectSummary(
      tx,
      destination.id,
      actor.id,
      access.capabilities.administer,
      access.capabilities.manageCloud,
    ),
  };
}

async function gather(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  organizationId: number,
  input: CreateSharedMultiRepoOrgProjectRequest,
): Promise<Repository[]> {
  const repositories: Repository[] = [];
  const coordinates = new Map<string, string>();
  const identities = new Map<string, string>();
  for (const source of input.sourceProjects) {
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      source.projectId,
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
      throw refuse(
        'repository_mismatch',
        'Every source must be an accessible shared project in this organization',
      );
    }
    const row = await tx.trackedWorkspace.findUnique({
      where: { id: access.workspace.id },
      select: {
        revision: true,
        location: true,
        topology: true,
        layout: true,
        repositories: {
          select: REPOSITORY_SELECT,
          orderBy: { ordinal: 'asc' },
        },
      },
    });
    if (!row || row.revision !== source.expectedRevision)
      throw refuse(
        'stale_selection',
        'The selected projects changed; refresh the selection',
      );
    if (
      row.location !== 'LOCAL' ||
      row.layout !== 'TREE' ||
      row.repositories.length < 1 ||
      row.repositories.length > SHARED_MULTI_REPO_LIMIT ||
      (row.topology !== 'SINGLE_REPO' && row.topology !== 'MULTI_REPO') ||
      (row.topology === 'SINGLE_REPO' && row.repositories.length !== 1)
    )
      throw refuse(
        'repository_mismatch',
        'The complete source definition cannot be used',
      );
    for (const repository of row.repositories) {
      if (
        repository.provider !== 'GITHUB' ||
        repository.host.toLowerCase() !== 'github.com' ||
        !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(repository.ownerLogin) ||
        !/^[a-z\d_.-]+$/i.test(repository.repoName) ||
        repository.repoName === '.' ||
        repository.repoName === '..'
      )
        throw refuse(
          'repository_mismatch',
          'Unsupported repository in source definition',
        );
      const id = identity(repository);
      const coordinate =
        `${repository.ownerLogin}/${repository.repoName}`.toLowerCase();
      if (
        (coordinates.has(coordinate) && coordinates.get(coordinate) !== id) ||
        (identities.has(id) && identities.get(id) !== coordinate)
      )
        throw refuse('repository_mismatch', 'Repository aliases conflict');
      coordinates.set(coordinate, id);
      if (!identities.has(id)) repositories.push(repository);
      identities.set(id, coordinate);
    }
  }
  if (repositories.length < 1 || repositories.length > SHARED_MULTI_REPO_LIMIT)
    throw refuse(
      'repository_mismatch',
      'Select between 1 and 32 unique repositories',
    );
  return repositories;
}

async function installation(
  tx: Prisma.TransactionClient,
  organizationId: number,
): Promise<string> {
  const row = await tx.organizationGitHubConnection.findUnique({
    where: { organizationId },
    select: { id: true, installationId: true, status: true, updatedAt: true },
  });
  if (!row || row.status !== 'ACTIVE')
    throw refuse(
      'repository_mismatch',
      'An active organization GitHub installation is required',
    );
  return JSON.stringify(row);
}

/** Atomic hosted definition creation; sources are read-only at every boundary. */
export async function createSharedMultiRepoOrgProject(
  actor: { id: number },
  request: CreateSharedMultiRepoOrgProjectRequest,
  options: SharedMultiRepoCreationOptions = {},
): Promise<CreateSharedMultiRepoOrgProjectResponse> {
  const input = parseCreateSharedMultiRepoOrgProjectRequest(request);
  if (!input)
    throw new TrackedWorkspaceServiceError(
      400,
      'Invalid shared multi-repo creation request',
      'invalid_request',
    );
  input.name = validateOrgProjectName(input.name);
  const key = `shared-multi-repo:${sha256(`${input.organizationId}:${input.creationKey}`)}`;
  // Versioned normalized submitted payload, deliberately independent of live rows.
  const digest = sha256(JSON.stringify({ version: 1, ...input }));
  const existing = await replay(prisma, actor, input, key, digest);
  if (existing) return existing;
  if (options.allowCreation === false) throw trackedWorkspaceNotFound();
  const prepared = await runSerializableWrite(async (tx) => {
    const org = await requireCreation(tx, actor, input.organizationId);
    return {
      org,
      repositories: await gather(tx, actor, org, input),
      installation: await installation(tx, org),
    };
  }, 'The selection changed; retry with the same creation key');
  const verified: Array<NonNullable<Awaited<ReturnType<RepositoryVerifier>>>> =
    [];
  // Bounded concurrency of one, with the shared GitHub client's network timeout.
  for (const repository of prepared.repositories) {
    const result =
      repository.providerRepoId === null
        ? await (options.verifyByName ?? verifyRepositoryByName)(
            prepared.org,
            repository.ownerLogin,
            repository.repoName,
          )
        : await (options.verifyRepository ?? verifyRepositoryInInstallation)(
            prepared.org,
            repository.providerRepoId,
          );
    if (
      !result ||
      (repository.providerRepoId !== null &&
        result.providerRepoId !== repository.providerRepoId) ||
      result.owner.toLowerCase() !== repository.ownerLogin.toLowerCase() ||
      result.name.toLowerCase() !== repository.repoName.toLowerCase()
    )
      throw refuse(
        'repository_mismatch',
        'The organization installation cannot verify every repository',
      );
    if (
      verified.some((known) => known.providerRepoId === result.providerRepoId)
    )
      throw refuse('repository_mismatch', 'Repository aliases conflict');
    verified.push(result);
  }
  try {
    return await runSerializableWrite(
      async (tx) => {
        const winner = await replay(tx, actor, input, key, digest);
        if (winner) return winner;
        const org = await requireCreation(tx, actor, input.organizationId);
        const repositories = await gather(tx, actor, org, input);
        if (
          JSON.stringify(repositories) !==
            JSON.stringify(prepared.repositories) ||
          (await installation(tx, org)) !== prepared.installation
        )
          throw refuse(
            'stale_selection',
            'The selection or GitHub installation changed; refresh it',
          );
        await assertOrganizationProjectNameAvailable(tx, org, input.name);
        await lockOrganizationRecommendations(tx, org, 'shared');
        const definition = await tx.trackedWorkspace.create({
          data: {
            ownerType: 'ORGANIZATION',
            ownerOrganizationId: org,
            createdByUserId: actor.id,
            name: input.name,
            privateMemory: input.privateMemory,
            source: 'MANUAL',
            visibility: 'ORGANIZATION',
            kind: 'CODE',
            location: 'LOCAL',
            topology: 'MULTI_REPO',
            layout: 'TREE',
            purpose: 'PROJECT',
            repositories: {
              create: verified.map((repository, ordinal) => ({
                provider: 'GITHUB',
                host: 'github.com',
                ownerLogin: repository.owner,
                repoName: repository.name,
                providerRepoId: repository.providerRepoId,
                defaultBranch: repository.defaultBranch,
                ordinal,
                verificationState: 'VERIFIED',
                verifiedAt: new Date(),
              })),
            },
          },
          select: { id: true, externalId: true },
        });
        await tx.trackedWorkspaceOrganizationGrant.create({
          data: {
            trackedWorkspaceId: definition.id,
            organizationId: org,
            grantedByUserId: actor.id,
          },
        });
        await tx.trackedWorkspaceUserGrant.create({
          data: {
            trackedWorkspaceId: definition.id,
            organizationId: org,
            userId: actor.id,
            grantedByUserId: actor.id,
            defaultListed: true,
          },
        });
        await writeAudit(tx, {
          organizationId: org,
          trackedWorkspaceId: definition.id,
          actorUserId: actor.id,
          eventType: 'DEFINITION_CREATED',
          changedFields: [
            'name',
            'repositories',
            'grants',
            'visibility',
            'privateMemory',
          ],
        });
        await tx.workspaceOperation.create({
          data: {
            actorUserId: actor.id,
            trackedWorkspaceId: definition.id,
            type: 'CREATE_DEFINITION',
            idempotencyKey: key,
            requestDigest: digest,
            fencingGeneration: 0,
            state: 'SUCCEEDED',
            leaseExpiresAt: null,
          },
        });
        await tx.sharedMultiRepoCreationReceipt.create({
          data: {
            actorUserId: actor.id,
            idempotencyKey: key,
            requestDigest: digest,
            organizationExternalId: input.organizationId,
            projectExternalId: definition.externalId,
          },
        });
        return {
          creationKey: input.creationKey,
          project: await loadOrgProjectSummary(
            tx,
            definition.id,
            actor.id,
            true,
            false,
          ),
        };
      },
      'Shared creation is unconfirmed; retry with the same creation key',
      { uniqueViolationRetries: 2 },
    );
  } catch (error) {
    if (
      !(error instanceof TrackedWorkspaceServiceError) ||
      error.code !== 'conflict'
    )
      throw error;
    const winner = await replay(prisma, actor, input, key, digest);
    if (winner) return winner;
    throw refuse(
      'creation_unconfirmed',
      'Shared creation is unconfirmed; retry with the same creation key',
    );
  }
}

/** Setup is a member action; repository access is verified again before its first claim. */
export async function verifySharedMultiRepoSetup(
  actor: { id: number },
  projectId: string,
  expectedRevision: number | undefined,
  options: SharedMultiRepoCreationOptions = {},
): Promise<{ revision: number; repositories: string; installation: string }> {
  await requireActor(prisma, actor);
  const access = await resolveTrackedWorkspaceAccess(actor, projectId, 'USE');
  if (
    !access.ok ||
    !access.capabilities.use ||
    access.workspace.ownerOrganizationId === null ||
    access.workspace.visibility !== 'ORGANIZATION'
  )
    throw trackedWorkspaceNotFound();
  const row = await prisma.trackedWorkspace.findUnique({
    where: { id: access.workspace.id },
    select: {
      revision: true,
      topology: true,
      repositories: { select: REPOSITORY_SELECT, orderBy: { ordinal: 'asc' } },
    },
  });
  if (
    !row ||
    row.topology !== 'MULTI_REPO' ||
    row.revision !== expectedRevision ||
    row.repositories.length < 1 ||
    row.repositories.length > 32
  )
    throw refuse(
      'stale_selection',
      'Refresh the complete project definition before setup',
    );
  const connection = await installation(
    prisma,
    access.workspace.ownerOrganizationId,
  );
  for (const repository of row.repositories) {
    if (repository.provider !== 'GITHUB' || repository.host !== 'github.com')
      throw refuse(
        'repository_mismatch',
        'Unsupported repository in shared definition',
      );
    const verified =
      repository.providerRepoId === null
        ? await (options.verifyByName ?? verifyRepositoryByName)(
            access.workspace.ownerOrganizationId,
            repository.ownerLogin,
            repository.repoName,
          )
        : await (options.verifyRepository ?? verifyRepositoryInInstallation)(
            access.workspace.ownerOrganizationId,
            repository.providerRepoId,
          );
    if (
      !verified ||
      (repository.providerRepoId !== null &&
        verified.providerRepoId !== repository.providerRepoId) ||
      verified.owner.toLowerCase() !== repository.ownerLogin.toLowerCase() ||
      verified.name.toLowerCase() !== repository.repoName.toLowerCase()
    )
      throw refuse(
        'repository_mismatch',
        'The organization installation cannot verify every repository',
      );
  }
  return {
    revision: row.revision,
    repositories: JSON.stringify(row.repositories),
    installation: connection,
  };
}

export async function recheckSharedMultiRepoSetup(
  tx: Prisma.TransactionClient,
  projectId: string,
  organizationId: number,
  evidence: { revision: number; repositories: string; installation: string },
): Promise<void> {
  const row = await tx.trackedWorkspace.findUnique({
    where: { externalId: projectId },
    select: {
      revision: true,
      repositories: { select: REPOSITORY_SELECT, orderBy: { ordinal: 'asc' } },
    },
  });
  if (
    !row ||
    row.revision !== evidence.revision ||
    JSON.stringify(row.repositories) !== evidence.repositories ||
    (await installation(tx, organizationId)) !== evidence.installation
  )
    throw refuse(
      'stale_selection',
      'The shared definition or installation changed during verification',
    );
}
