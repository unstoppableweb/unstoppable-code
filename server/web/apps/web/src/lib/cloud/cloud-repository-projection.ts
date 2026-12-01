// ---------------------------------------------------------------------------
// Repository-backed cloud projects: stored rows -> browser DTOs (REG-3021).
// Server-only (reads the stored manifest snapshot).
//
// Every listing and settings path projects a workspace's repository through
// these functions, from rows its own query already loaded (no per-row
// lookups). The projection fails closed: a stored state that does not satisfy
// the browser contract's invariants yields `null`, never a partially valid
// DTO, and never a Cowork reading of a REPOSITORY row. Clone and browse URLs
// are derived from the stored identity, never stored or echoed from input.
// ---------------------------------------------------------------------------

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

/** The project's own repository: the single one, or a multi-repo root. */
const ROOT_REPOSITORY_ORDINAL = 0;
const GITHUB_HOST = 'github.com';
/** What an unknown stored failure code reads as (same rule as the store). */
const UNKNOWN_STORED_FAILURE: CloudRepositoryFailureCode =
  'cloud-repository-provisioning-failed';

/** Repository columns a listing row needs for its summary. */
export const CLOUD_WORKSPACE_REPOSITORY_SUMMARY_SELECT = {
  ordinal: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  subdirectoryName: true,
} as const satisfies Prisma.CloudWorkspaceRepositorySelect;

/** Repository columns the settings DTO needs. */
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

/**
 * `include.repositories` for a listing query: the summary is the root's, and
 * a multi-repo project's later rows name its children.
 */
export const CLOUD_WORKSPACE_REPOSITORY_SUMMARY_INCLUDE = {
  select: CLOUD_WORKSPACE_REPOSITORY_SUMMARY_SELECT,
  orderBy: { ordinal: 'asc' },
} as const;

/** `include.repositories` for an owned-workspace (settings) read. */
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

/** The workspace columns a repository projection reads. */
export interface CloudRepositoryWorkspaceColumns {
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  readonly repositoryProvisioningErrorCode: string | null;
  readonly coreSandboxTemplateId: string | null;
  readonly sandboxTemplateRevision: number;
  readonly manifestCommitSha: string | null;
  readonly manifestHash: string | null;
  readonly repositoryManifestSnapshot: unknown;
  /** Absent reads as MANIFEST (rows and fixtures before Add repository). */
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

/** The ordinal-0 repository, or null when there is none. */
function rootRepository<Row extends { readonly ordinal: number }>(
  repositories: readonly Row[] | undefined,
): Row | null {
  return (
    repositories?.find(
      (repository) => repository.ordinal === ROOT_REPOSITORY_ORDINAL,
    ) ?? null
  );
}

/**
 * Every row after the root in ordinal order, with its canopy.json id, or
 * null when one is not mounted at `workspace/repos/<id>` under a `workspace`
 * root.
 */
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

/**
 * The canopy.json children in ordinal order, or null when one is not a
 * GitHub repository mounted at `workspace/repos/<id>` under a `workspace`
 * root.
 */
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

/**
 * The canopy.json `name` of each child of a stored multi-repo manifest
 * snapshot, by its id: what desktop shows for it (REG-3023). Empty for a
 * single-repository or unreadable snapshot, and a name that is not one line
 * of bounded plain text is left out: those repositories show their GitHub
 * names instead, since a name is display only.
 */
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

/** {@link cloudManifestChildNames} of the project a worktree belongs to. */
export async function readCloudWorktreeChildNames(
  worktreeExternalId: string,
): Promise<ReadonlyMap<string, string>> {
  // Loaded lazily, as the readers that call this load their own rows.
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

/**
 * A combined project's summary: rootless, so its first repository is the
 * summary and every later one a child named by its GitHub name. Null when
 * any repository is not mounted at `workspace/repos/<id>`.
 */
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

/**
 * A listing row's `repository`: null for Cowork, and null (which the browser
 * reader treats as inconsistent, failing closed) for a REPOSITORY row whose
 * repository or setup state is unreadable. A multi-repo project's summary is
 * its root's plus its `children`, named from the stored manifest snapshot
 * when the caller loaded it. A combined project's is rootless and marked
 * with `composition`.
 */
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
    // Absent, not empty, so a single repository's summary is unchanged.
    ...(children.length === 0
      ? {}
      : {
          children: children.map(({ id, row }) => ({
            id,
            // Desktop's name for a child: its canopy.json `name`.
            name: names.get(id) ?? row.repoName,
          })),
        }),
  };
  return isCloudWorkspaceRepositorySummaryDto(summary) ? summary : null;
}

/** The stored failure as the DTO reports it; null unless FAILED. */
function storedFailure(
  state: RepositoryProvisioningState,
  code: string | null,
): CloudRepositoryFailureCode | null {
  if (state !== 'FAILED') return null;
  return code !== null && isCloudRepositoryFailureCode(code)
    ? code
    : UNKNOWN_STORED_FAILURE;
}

/**
 * The settings/creation repository DTO of a REPOSITORY workspace, or null for
 * Cowork and for any stored state the browser contract would reject (a
 * missing root repository, a malformed child row, an unreadable snapshot,
 * digests that disagree with it, an identity URLs cannot be derived from).
 * The DTO is the root's; a multi-repo project adds its `children`.
 */
export function toCloudWorkspaceRepositoryDto(
  workspace: CloudRepositoryWorkspaceColumns,
  repositories: readonly CloudWorkspaceRepositoryDetailRow[] | undefined,
): CloudWorkspaceRepositoryDto | null {
  const state = workspace.repositoryProvisioningState;
  if (
    workspace.executionKind !== 'REPOSITORY' ||
    state === null ||
    // A combination has no manifest or root to describe here (Add
    // repository); its listing summary carries it.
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
    // Absent, not empty, so a single repository's DTO is unchanged.
    ...(children.length === 0 ? {} : { children }),
  };
  return isCloudWorkspaceRepositoryDto(dto) ? dto : null;
}

/** The repository name the request itself named, when it named one. */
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

/**
 * The project name to store. The UI derives a repository project's name from
 * the repository it selected, typed or created, possibly in different case
 * (a URL is case-folded) or before a rename GitHub resolved. When the
 * request's name is that derivation (it equals, ignoring case, the resolved
 * repository name or the name the request carried), the stored name is
 * GitHub's resolved one; a name the user chose is kept as typed.
 */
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
