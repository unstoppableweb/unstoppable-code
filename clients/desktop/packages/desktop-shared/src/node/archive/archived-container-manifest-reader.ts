import type { Dirent } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  isArchivedContainerManifest as isArchivedContainerManifestContract,
  isArchivedGitSnapshotRef,
} from '../../lib/archived-container-contracts';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type {
  ArchivedContainerManifest,
  ArchivedGitRepositoryState,
  ArchivedGitState,
} from '../../types';

const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const ARCHIVE_REF_NAMESPACE = 'refs/app/archived-containers';

function isGitRepositoryState(
  value: unknown,
): value is ArchivedGitRepositoryState {
  return (
    isRecord(value) &&
    typeof value.repoId === 'string' &&
    value.repoId.length > 0 &&
    typeof value.repoName === 'string' &&
    value.repoName.length > 0 &&
    typeof value.relativePath === 'string' &&
    typeof value.referenceRepoPath === 'string' &&
    isAbsolute(value.referenceRepoPath) &&
    (value.branchName === undefined ||
      (typeof value.branchName === 'string' && value.branchName.length > 0)) &&
    (value.comparisonBaseBranch === undefined ||
      (typeof value.comparisonBaseBranch === 'string' &&
        value.comparisonBaseBranch.length > 0)) &&
    (value.baseBranchCommit === undefined ||
      (typeof value.comparisonBaseBranch === 'string' &&
        typeof value.baseBranchCommit === 'string' &&
        GIT_OBJECT_ID_RE.test(value.baseBranchCommit))) &&
    GIT_OBJECT_ID_RE.test(String(value.comparisonBaseCommit)) &&
    GIT_OBJECT_ID_RE.test(String(value.headCommit)) &&
    GIT_OBJECT_ID_RE.test(String(value.indexSnapshotCommit)) &&
    GIT_OBJECT_ID_RE.test(String(value.worktreeSnapshotCommit)) &&
    typeof value.snapshotRef === 'string' &&
    value.snapshotRef.length > 0 &&
    (value.attributePolicy === undefined ||
      value.attributePolicy === 'ignore-in-tree-attributes')
  );
}

function validateRepoId(repoId: string): void {
  if (
    repoId !== SINGLE_REPO_USAGE_REPO_ID &&
    repoId !== WORKSPACE_ROOT_REPO_ID
  ) {
    validateId(repoId, 'repoId');
  }
}

export function buildArchivedContainerSnapshotRef(
  workspaceId: string,
  containerId: string,
  repoId: string,
  generation?: string,
): string {
  validateId(workspaceId, 'workspaceId');
  validateId(containerId, 'containerId');
  validateRepoId(repoId);
  if (
    generation !== undefined &&
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      generation,
    )
  )
    throw new Error('Invalid archive capture generation.');
  // Underscores reserve this component outside the repository-ID charset.
  return `${ARCHIVE_REF_NAMESPACE}/${workspaceId}/${containerId}/${generation === undefined ? '' : `__generations__/${generation}/`}${repoId}`;
}

export function isArchivedContainerSnapshotRef(
  workspaceId: string,
  containerId: string,
  repoId: string,
  ref: string,
): boolean {
  // Retain the host's ID validation before applying the portable disk contract.
  buildArchivedContainerSnapshotRef(workspaceId, containerId, repoId);
  return isArchivedGitSnapshotRef(workspaceId, containerId, repoId, ref);
}

export function assertArchivedGitStateManifestIdentity(args: {
  workspaceId: string;
  containerId: string;
  workspaceType: 'single-repo' | 'multi-repo';
  gitState: ArchivedGitState;
  allowEmptyRepositories?: boolean;
}): void {
  if (
    (args.gitState.version !== 1 && args.gitState.version !== 2) ||
    args.gitState.diffFormatVersion !== 1 ||
    (args.gitState.repositories.length === 0 && !args.allowEmptyRepositories)
  ) {
    throw new Error('Invalid archived Git state version.');
  }
  const seen = new Set<string>();
  for (const repository of args.gitState.repositories) {
    if (!isGitRepositoryState(repository) || seen.has(repository.repoId)) {
      throw new Error('Invalid archived Git repository state.');
    }
    seen.add(repository.repoId);
    const expectedRelativePath =
      repository.repoId === SINGLE_REPO_USAGE_REPO_ID ||
      repository.repoId === WORKSPACE_ROOT_REPO_ID
        ? '.'
        : `repos/${repository.repoId}`;
    if (
      repository.relativePath !== expectedRelativePath ||
      !isArchivedContainerSnapshotRef(
        args.workspaceId,
        args.containerId,
        repository.repoId,
        repository.snapshotRef,
      )
    ) {
      throw new Error('Invalid archived Git repository identity.');
    }
  }
  if (
    args.workspaceType === 'single-repo' &&
    (args.gitState.repositories.length !== 1 ||
      args.gitState.repositories[0]?.repoId !== SINGLE_REPO_USAGE_REPO_ID)
  ) {
    throw new Error('Invalid single-repository archived Git state.');
  }
}

function isArchivedContainerManifest(
  value: unknown,
): value is ArchivedContainerManifest {
  if (!isRecord(value)) return false;
  const originalWorktree = value.originalWorktree;
  if (isRecord(originalWorktree)) {
    if (typeof value.projectId !== 'string') return false;
    const version =
      'id' in originalWorktree
        ? 1
        : 'uuid' in originalWorktree && 'displayName' in originalWorktree
          ? 2
          : null;
    if (version === null) return false;
    if (
      readWorktreeRowIdentity(value.projectId, version, originalWorktree) ===
      null
    )
      return false;
  }
  if (!isArchivedContainerManifestContract(value)) return false;
  const manifest = value;
  try {
    validateId(manifest.id, 'containerId');
    validateId(manifest.projectId, 'projectId');
    if (manifest.version === 2) {
      assertArchivedGitStateManifestIdentity({
        workspaceId: manifest.projectId,
        containerId: manifest.id,
        workspaceType: manifest.workspaceType,
        gitState: manifest.gitState,
        allowEmptyRepositories: manifest.restoreScope === 'workspace-root-only',
      });
    }
  } catch {
    return false;
  }
  return true;
}

export async function readArchivedContainerManifestFile(
  projectId: string,
  containerId: string,
  filePath: string,
): Promise<ArchivedContainerManifest> {
  const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
  if (
    !isArchivedContainerManifest(parsed) ||
    parsed.projectId !== projectId ||
    parsed.id !== containerId
  ) {
    throw new Error(`Invalid archived container manifest: ${filePath}`);
  }
  const originalWorktree = parsed.originalWorktree;
  if (originalWorktree !== undefined) {
    const row: Record<string, unknown> = Object.fromEntries(
      Object.entries(originalWorktree),
    );
    const version =
      'id' in row ? 1 : 'uuid' in row && 'displayName' in row ? 2 : null;
    if (version === null)
      throw new Error(`Invalid archived worktree identity: ${filePath}`);
    const identity = readWorktreeRowIdentity(projectId, version, row);
    if (identity === null)
      throw new Error(`Invalid archived worktree identity: ${filePath}`);
    Object.assign(originalWorktree, identity);
    Reflect.deleteProperty(originalWorktree, 'id');
  }
  return parsed;
}

async function safeReadDir(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function listArchivedContainerManifestsIn(
  projectId: string,
  getArchivedContainersRootDir: (projectId: string) => string,
  readManifestFile: (
    projectId: string,
    containerId: string,
  ) => Promise<ArchivedContainerManifest>,
): Promise<ArchivedContainerManifest[]> {
  const manifests: ArchivedContainerManifest[] = [];
  for (const entry of await safeReadDir(
    getArchivedContainersRootDir(projectId),
  )) {
    if (!entry.isDirectory()) continue;
    try {
      validateId(entry.name, 'containerId');
      manifests.push(await readManifestFile(projectId, entry.name));
    } catch {
      // A manifest-less/incomplete or corrupt directory is never visible.
    }
  }
  return manifests.sort((left, right) =>
    right.archivedAt.localeCompare(left.archivedAt),
  );
}

export {
  ARCHIVE_REF_NAMESPACE,
  GIT_OBJECT_ID_RE,
  isArchivedContainerManifest,
  isGitRepositoryState,
  safeReadDir,
  validateRepoId,
};
