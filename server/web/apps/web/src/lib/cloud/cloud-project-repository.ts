import { isGitHubAppConfigured } from '@/lib/github/app-client';
import { createGitHubCloudConnectionStore } from '@/lib/github/cloud-connection-store';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { assertCloudWorkOwner } from './cloud-work-owner';

export type CloudProjectRepositoryErrorCode =
  | 'project_not_found'
  | 'unsupported_project'
  | 'github_not_connected';

const ERROR_MESSAGES: Record<CloudProjectRepositoryErrorCode, string> = {
  project_not_found: 'Project not found.',
  unsupported_project:
    'This project does not have a supported GitHub repository.',
  github_not_connected: 'GitHub is not connected for this repository.',
};

export class CloudProjectRepositoryError extends Error {
  readonly code: CloudProjectRepositoryErrorCode;

  constructor(code: CloudProjectRepositoryErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'CloudProjectRepositoryError';
    this.code = code;
  }
}

export interface CloudProjectRepository {
  readonly repositoryExternalId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly providerRepoId: string;
  readonly defaultBranch: string;
  readonly installationId: number;
}

export interface ResolveCloudProjectRepositoryInput {
  readonly userId: number;
  readonly workspaceExternalId: string;
}

function projectNotFound(): never {
  throw new CloudProjectRepositoryError('project_not_found');
}

function unsupportedProject(): never {
  throw new CloudProjectRepositoryError('unsupported_project');
}

function githubNotConnected(): never {
  throw new CloudProjectRepositoryError('github_not_connected');
}

function parseSafeInstallationId(value: string): number | null {
  if (!/^[1-9][0-9]*$/.test(value)) return null;
  const installationId = Number(value);
  return Number.isSafeInteger(installationId) ? installationId : null;
}

async function requirePersonalInstallation(
  userId: number,
  installationId: string,
): Promise<void> {
  const snapshot = await createGitHubCloudConnectionStore().read(userId);
  if (
    snapshot === null ||
    snapshot.connection.status !== 'ACTIVE' ||
    snapshot.connection.verifiedGeneration === null
  ) {
    githubNotConnected();
  }

  const target = snapshot.targets.find(
    (candidate) =>
      candidate.installationId === installationId &&
      candidate.verificationGeneration ===
        snapshot.connection.verifiedGeneration,
  );
  if (
    target === undefined ||
    target.status !== 'ACTIVE' ||
    !target.permissionsApproved ||
    target.adoptedAt === null ||
    target.coreProjectSourceId === null ||
    target.adoptErrorCode !== null
  ) {
    githubNotConnected();
  }
}

async function requireOrganizationInstallation(
  organizationId: number,
  installationId: number,
): Promise<void> {
  const connection = await prisma.organizationGitHubConnection.findUnique({
    where: { organizationId },
    select: { installationId: true, status: true },
  });
  if (
    connection === null ||
    connection.status !== 'ACTIVE' ||
    connection.installationId !== installationId
  ) {
    githubNotConnected();
  }
}

/** Resolve the stored root repository after checking the project's owner and GitHub installation. */
export async function resolveCloudProjectRepository(
  input: ResolveCloudProjectRepositoryInput,
): Promise<CloudProjectRepository> {
  if (!isUuid(input.workspaceExternalId)) projectNotFound();

  const workspace = await prisma.cloudWorkspace.findUnique({
    where: { externalId: input.workspaceExternalId },
    select: {
      id: true,
      archivedAt: true,
      purgedAt: true,
      installedFromTemplateClaimToken: true,
      executionKind: true,
      account: {
        select: { userId: true },
      },
      ownerOrganization: { select: { id: true, externalId: true } },
    },
  });
  if (
    workspace === null ||
    workspace.archivedAt !== null ||
    workspace.purgedAt !== null ||
    workspace.installedFromTemplateClaimToken !== null ||
    workspace.account.userId !== input.userId
  ) {
    projectNotFound();
  }

  try {
    await assertCloudWorkOwner(input.userId, workspace.ownerOrganization);
  } catch (error) {
    if (error instanceof WorkOwnerRefusedError) projectNotFound();
    throw error;
  }

  if (workspace.executionKind !== 'REPOSITORY') unsupportedProject();

  const repositories = await prisma.cloudWorkspaceRepository.findMany({
    where: { cloudWorkspaceId: workspace.id },
    orderBy: { ordinal: 'asc' },
    take: 1,
    select: {
      externalId: true,
      provider: true,
      host: true,
      ownerLogin: true,
      repoName: true,
      providerRepoId: true,
      defaultBranch: true,
      installationId: true,
    },
  });
  const rootRepository = repositories[0];
  if (
    rootRepository === undefined ||
    rootRepository.provider !== 'GITHUB' ||
    rootRepository.host !== 'github.com'
  ) {
    unsupportedProject();
  }

  const installationId = parseSafeInstallationId(rootRepository.installationId);
  if (installationId === null || !isGitHubAppConfigured()) {
    githubNotConnected();
  }

  await requirePersonalInstallation(
    input.userId,
    rootRepository.installationId,
  );

  const ownerOrganization = workspace.ownerOrganization;
  if (ownerOrganization !== null) {
    await requireOrganizationInstallation(ownerOrganization.id, installationId);
  }

  return {
    repositoryExternalId: rootRepository.externalId,
    ownerLogin: rootRepository.ownerLogin,
    repoName: rootRepository.repoName,
    providerRepoId: rootRepository.providerRepoId,
    defaultBranch: rootRepository.defaultBranch,
    installationId,
  };
}
