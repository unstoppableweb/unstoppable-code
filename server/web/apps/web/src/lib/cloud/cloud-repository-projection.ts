import type { Prisma } from '../../../generated/client';
import {
  deriveGitHubRepositoryUrls,
  parseGitHubRepositoryUrl,
} from '@/lib/github/repository-url';
import { parseCloudManifestSnapshot } from './cloud-manifest';
import {
  CLOUD_WORKSPACE_ROOT_SUBDIRECTORY,
  isCloudRepositoryDisplayName,
  isCloudRepositoryFailureCode,
  isCloudWorkspaceRepositoryDto,
  isCloudWorkspaceRepositorySummaryDto,
  readCloudChildRepositoryId,
  type CloudRepositoryCreateRequest,
  type CloudRepositoryFailureCode,
  type CloudRepositorySourceInput,
  type CloudWorkspaceChildRepositoryDto,
  type CloudWorkspaceChildRepositorySummaryDto,
  type CloudWorkspaceExecutionKind,
  type CloudWorkspaceRepositoryDto,
  type CloudWorkspaceRepositorySourceKind,
  type CloudWorkspaceRepositorySummaryDto,
  type GitHubRepositoryVisibility,
  type RepositoryProvisioningState,
} from './cloud-repository-contracts';
import { isCloudRepositoryProvisioningRetryable } from './cloud-repository-errors';
import type { CloudRepositoryResolvedIdentity } from './cloud-repository-store';

const ROOT_REPOSITORY_ORDINAL = 0;
const GITHUB_HOST = 'github.com';
const UNKNOWN_STORED_FAILURE: CloudRepositoryFailureCode =
  'cloud-repository-provisioning-failed';

export const CLOUD_WORKSPACE_REPOSITORY_SUMMARY_SELECT = {
  ordinal: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  subdirectoryName: true,
} as const satisfies Prisma.CloudWorkspaceRepositorySelect;

export const CLOUD_WORKSPACE_REPOSITORY_DETAIL_SELECT = {
  ordinal: true,
  host: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  defaultBranch: true,
  verifiedAt: true,
  visibility: true,
  installationId: true,
  subdirectoryName: true,
} as const satisfies Prisma.CloudWorkspaceRepositorySelect;

export const CLOUD_WORKSPACE_REPOSITORY_SUMMARY_INCLUDE = {
  select: CLOUD_WORKSPACE_REPOSITORY_SUMMARY_SELECT,
  orderBy: { ordinal: 'asc' },
} as const;

export const CLOUD_WORKSPACE_REPOSITORY_DETAIL_INCLUDE = {
  select: CLOUD_WORKSPACE_REPOSITORY_DETAIL_SELECT,
  orderBy: { ordinal: 'asc' },
} as const;

export type CloudWorkspaceRepositorySummaryRow =
  Prisma.CloudWorkspaceRepositoryGetPayload<{
    select: typeof CLOUD_WORKSPACE_REPOSITORY_SUMMARY_SELECT;
  }>;

export type CloudWorkspaceRepositoryDetailRow =
  Prisma.CloudWorkspaceRepositoryGetPayload<{
    select: typeof CLOUD_WORKSPACE_REPOSITORY_DETAIL_SELECT;
  }>;

export interface CloudRepositoryWorkspaceColumns {
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  readonly repositoryProvisioningErrorCode: string | null;
  readonly coreSandboxTemplateId: string | null;
  readonly sandboxTemplateRevision: number;
  readonly manifestCommitSha: string | null;
  readonly manifestHash: string | null;
  readonly repositoryManifestSnapshot: unknown;
  readonly repositorySourceKind?: CloudWorkspaceRepositorySourceKind;
}

const VISIBILITY: Readonly<
  Record<
    NonNullable<CloudWorkspaceRepositoryDetailRow['visibility']>,
    GitHubRepositoryVisibility
  >
> = {
  PUBLIC: 'public',
  PRIVATE: 'private',
  INTERNAL: 'internal',
};

function rootRepository<Row extends { readonly ordinal: number }>(
  repositories: readonly Row[] | undefined,
): Row | null {
  return (
    repositories?.find(
      (repository) => repository.ordinal === ROOT_REPOSITORY_ORDINAL,
    ) ?? null
  );
}

function childRows<
  Row extends { readonly ordinal: number; readonly subdirectoryName: string },
>(
  root: Row,
  repositories: readonly Row[],
): { readonly id: string; readonly row: Row }[] | null {
  const rows = repositories
    .filter((repository) => repository.ordinal !== ROOT_REPOSITORY_ORDINAL)
    .sort((left, right) => left.ordinal - right.ordinal);
  if (
    rows.length > 0 &&
    root.subdirectoryName !== CLOUD_WORKSPACE_ROOT_SUBDIRECTORY
  ) {
    return null;
  }
  const children: { readonly id: string; readonly row: Row }[] = [];
  for (const row of rows) {
    const id = readCloudChildRepositoryId(row.subdirectoryName);
    if (id === null) return null;
    children.push({ id, row });
  }
  return children;
}

function childRepositories(
  root: CloudWorkspaceRepositoryDetailRow,
  repositories: readonly CloudWorkspaceRepositoryDetailRow[],
): CloudWorkspaceChildRepositoryDto[] | null {
  const rows = childRows(root, repositories);
  if (rows === null) return null;
  const children: CloudWorkspaceChildRepositoryDto[] = [];
  for (const { id, row } of rows) {
    const urls = deriveGitHubRepositoryUrls(row.ownerLogin, row.repoName);
    if (urls === null || row.host !== GITHUB_HOST) return null;
    children.push({
      id,
      fullName: `${row.ownerLogin}/${row.repoName}`,
      htmlUrl: urls.htmlUrl,
      defaultBranch: row.defaultBranch,
    });
  }
  return children;
}

export function cloudManifestChildNames(
  snapshot: unknown,
): ReadonlyMap<string, string> {
  const parsed = parseCloudManifestSnapshot(snapshot);
  const names = new Map<string, string>();
  if (parsed?.schemaVersion !== 2) return names;
  for (const repo of parsed.repos) {
    if (isCloudRepositoryDisplayName(repo.name)) names.set(repo.id, repo.name);
  }
  return names;
}

export async function readCloudWorktreeChildNames(
  worktreeExternalId: string,
): Promise<ReadonlyMap<string, string>> {
  const { prisma } = await import('@/lib/prisma');
  const worktree = await prisma.cloudWorktree.findUnique({
    where: { externalId: worktreeExternalId },
    select: {
      cloudWorkspace: { select: { repositoryManifestSnapshot: true } },
    },
  });
  return cloudManifestChildNames(
    worktree?.cloudWorkspace.repositoryManifestSnapshot,
  );
}

function compositionSummary(
  state: RepositoryProvisioningState,
  temporary: boolean,
  repositories: readonly CloudWorkspaceRepositorySummaryRow[],
): CloudWorkspaceRepositorySummaryDto | null {
  const rows = [...repositories].sort(
    (left, right) => left.ordinal - right.ordinal,
  );
  const [first, ...rest] = rows;
  if (
    first === undefined ||
    readCloudChildRepositoryId(first.subdirectoryName) === null
  ) {
    return null;
  }
  const children: CloudWorkspaceChildRepositorySummaryDto[] = [];
  for (const row of rest) {
    const id = readCloudChildRepositoryId(row.subdirectoryName);
    if (id === null) return null;
    children.push({ id, name: row.repoName });
  }
  const summary: CloudWorkspaceRepositorySummaryDto = {
    fullName: `${first.ownerLogin}/${first.repoName}`,
    providerRepoId: first.providerRepoId,
    provisioningState: state,
    ...(children.length === 0 ? {} : { children }),
    composition: { temporary },
  };
  return isCloudWorkspaceRepositorySummaryDto(summary) ? summary : null;
}

export function toCloudWorkspaceRepositorySummary(
  workspace: Pick<
    CloudRepositoryWorkspaceColumns,
    'executionKind' | 'repositoryProvisioningState' | 'repositorySourceKind'
  > & {
    readonly repositoryManifestSnapshot?: unknown;
    readonly temporary?: boolean;
  },
  repositories: readonly CloudWorkspaceRepositorySummaryRow[] | undefined,
): CloudWorkspaceRepositorySummaryDto | null {
  const state = workspace.repositoryProvisioningState;
  if (workspace.executionKind !== 'REPOSITORY' || state === null) return null;
  if (repositories === undefined) return null;
  if (workspace.repositorySourceKind === 'COMPOSITION') {
    return compositionSummary(
      state,
      workspace.temporary === true,
      repositories,
    );
  }
  const repository = rootRepository(repositories);
  if (repository === null) return null;
  const children = childRows(repository, repositories);
  if (children === null) return null;
  const names =
    children.length === 0
      ? new Map<string, string>()
      : cloudManifestChildNames(workspace.repositoryManifestSnapshot);
  const summary: CloudWorkspaceRepositorySummaryDto = {
    fullName: `${repository.ownerLogin}/${repository.repoName}`,
    providerRepoId: repository.providerRepoId,
    provisioningState: state,
    ...(children.length === 0
      ? {}
      : {
          children: children.map(({ id, row }) => ({
            id,
            name: names.get(id) ?? row.repoName,
          })),
        }),
  };
  return isCloudWorkspaceRepositorySummaryDto(summary) ? summary : null;
}

function storedFailure(
  state: RepositoryProvisioningState,
  code: string | null,
): CloudRepositoryFailureCode | null {
  if (state !== 'FAILED') return null;
  return code !== null && isCloudRepositoryFailureCode(code)
    ? code
    : UNKNOWN_STORED_FAILURE;
}

export function toCloudWorkspaceRepositoryDto(
  workspace: CloudRepositoryWorkspaceColumns,
  repositories: readonly CloudWorkspaceRepositoryDetailRow[] | undefined,
): CloudWorkspaceRepositoryDto | null {
  const state = workspace.repositoryProvisioningState;
  if (
    workspace.executionKind !== 'REPOSITORY' ||
    state === null ||
    workspace.repositorySourceKind === 'COMPOSITION'
  ) {
    return null;
  }
  const repository = rootRepository(repositories);
  const snapshot = parseCloudManifestSnapshot(
    workspace.repositoryManifestSnapshot,
  );
  if (
    repositories === undefined ||
    repository === null ||
    repository.host !== GITHUB_HOST ||
    snapshot === null ||
    snapshot.commitSha !== workspace.manifestCommitSha ||
    snapshot.hash !== workspace.manifestHash
  ) {
    return null;
  }
  const urls = deriveGitHubRepositoryUrls(
    repository.ownerLogin,
    repository.repoName,
  );
  const children = childRepositories(repository, repositories);
  if (urls === null || children === null) return null;
  const errorCode = storedFailure(
    state,
    workspace.repositoryProvisioningErrorCode,
  );
  const dto: CloudWorkspaceRepositoryDto = {
    provider: 'github',
    host: GITHUB_HOST,
    ownerLogin: repository.ownerLogin,
    repoName: repository.repoName,
    fullName: `${repository.ownerLogin}/${repository.repoName}`,
    providerRepoId: repository.providerRepoId,
    visibility:
      repository.visibility === null ? null : VISIBILITY[repository.visibility],
    defaultBranch: repository.defaultBranch,
    verifiedAt: repository.verifiedAt.toISOString(),
    htmlUrl: urls.htmlUrl,
    cloneUrl: urls.cloneUrl,
    installationId: repository.installationId,
    subdirectoryName: repository.subdirectoryName,
    provisioning: {
      state,
      errorCode,
      retryable: isCloudRepositoryProvisioningRetryable(state, errorCode),
    },
    coreSandboxTemplateId: workspace.coreSandboxTemplateId,
    manifest: {
      commitSha: snapshot.commitSha,
      hash: snapshot.hash,
      present: snapshot.present,
    },
    templateRevision: workspace.sandboxTemplateRevision,
    warnings: snapshot.warnings.map((warning) => ({
      code: warning.code,
      scriptName: warning.scriptName,
      ...(warning.repoId === undefined ? {} : { repoId: warning.repoId }),
    })),
    ...(children.length === 0 ? {} : { children }),
  };
  return isCloudWorkspaceRepositoryDto(dto) ? dto : null;
}

function requestedRepositoryName(
  source: CloudRepositorySourceInput,
): string | null {
  switch (source.source) {
    case 'github-picker':
      return null;
    case 'github-url': {
      const parsed = parseGitHubRepositoryUrl(source.url);
      return parsed.ok ? parsed.repo : null;
    }
    case 'create-new':
      return source.name;
  }
}

export function deriveRepositoryWorkspaceName(
  request: CloudRepositoryCreateRequest,
  identity: Pick<CloudRepositoryResolvedIdentity, 'repoName'>,
): string {
  const name = request.name.toLowerCase();
  const derivedFrom = [
    identity.repoName,
    requestedRepositoryName(request.repository),
  ];
  return derivedFrom.some(
    (candidate) => candidate !== null && candidate.toLowerCase() === name,
  )
    ? identity.repoName
    : request.name;
}
