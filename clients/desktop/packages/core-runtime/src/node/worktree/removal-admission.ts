import { access, lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  CORE_WORKTREE_REMOVAL_ADMISSION_QUERY_DEFINITIONS,
  WORKTREE_REMOVAL_SOURCE_UNAVAILABLE_MESSAGE,
  type CoreWorktreeRemovalAdmissionCheckParams,
  type CoreWorktreeRemovalAdmissionCheckResult,
} from '@canopy/protocol/canopy-core';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isValidId, validateId } from '../identifiers';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import { isErrnoException, isRecord } from '../type-guards';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { W5WorktreeListRow } from '../w5/worktree-list-repository';
import {
  worktreeCheckoutNameOfRow,
  worktreeSavedReferencesOfRow,
} from '../w5/worktree-storage-keys';
import {
  includedMemberCheckouts,
  memberCheckouts,
  type MemberCheckoutRepo,
} from '../workspace/member-checkouts';
import {
  referenceRepoRoot,
  type ReferenceRepoRoot,
} from '../workspace/repo-shadow-baseline';
import { overlaySourceRepos } from '../workspace/source-overlay';
import type { WorkspaceConfigNormalizer } from '../workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '../workspace/workspace-config-types';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';

/*
 * CAN-9912 L6 row 67 (`worktree:check-removal-admission` ->
 * `core.worktree.removalAdmission.check`): read-only preview of CAN-5158
 * source admission for ordinary worktree archive/delete. Reads workspace
 * metadata, worktrees, archived-container manifests/staged descriptors, and
 * checkout `.git` pointers under `dataRoot`, and probes `rev-parse
 * --git-common-dir` through the daemon's read-only Git port. Writes nothing
 * and reserves nothing.
 */

export const REMOVAL_ADMISSION_FILE_MAX_BYTES = 8 * 1024 * 1024;

const ARCHIVE_REF_NAMESPACE = 'refs/app/archived-containers';
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const GENERATION_UUID_V4_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface ArchivedGitRepositoryState {
  readonly repoId: string;
  readonly repoName: string;
  readonly relativePath: string;
  readonly referenceRepoPath: string;
  readonly comparisonBaseCommit: string;
  readonly headCommit: string;
  readonly indexSnapshotCommit: string;
  readonly worktreeSnapshotCommit: string;
  readonly snapshotRef: string;
  readonly attributePolicy?: 'ignore-in-tree-attributes';
}

interface ArchivedGitTeardownJournal {
  readonly phase: 'quarantine-pending' | 'verified';
  readonly canonicalPath: string;
  readonly quarantinePath: string;
  readonly enteredAt: string;
}

interface ArchivedGitStagedDescriptor {
  readonly version: 1 | 2;
  readonly status: 'capturing' | 'ready';
  readonly repositories: readonly ArchivedGitRepositoryState[];
  readonly teardown?: ArchivedGitTeardownJournal;
}

interface ArchivedRepositoryDefinition {
  readonly repoId: string;
  readonly repoName: string;
  readonly relativePath: string;
  readonly referenceRepoPath: string;
  readonly worktreeRepoPath?: string;
}

interface RecoveryRepositoryCandidate {
  readonly repoId: string;
  readonly referenceRepoPath: string;
  readonly relativePath: string;
}

export interface WorktreeRemovalAdmissionReaderOptions {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly normalizer: WorkspaceConfigNormalizer;
  /** Resolves a linked worktree path to its reference repo root (like main's `resolveProjectReferenceRepoPath`). */
  readonly resolveReferenceRepoPath?: ReferenceRepoRoot;
  /** Runs read-only `git rev-parse --git-common-dir` against `repositoryPath`; rejects if unavailable. */
  readonly probeGitCommonDir: (
    repositoryPath: string,
    signal: AbortSignal,
  ) => Promise<string>;
  /**
   * Runs read-only `git rev-parse --verify --quiet <ref>^{object}` against
   * `repositoryPath`, used to verify pinned commits/refs in legacy pre-PR
   * staged descriptors with a teardown journal.
   */
  readonly readGitRefObject: (
    repositoryPath: string,
    ref: string,
    signal: AbortSignal,
  ) => Promise<string>;
}

export interface WorktreeRemovalAdmissionReader {
  check(
    params: CoreWorktreeRemovalAdmissionCheckParams,
    signal: AbortSignal,
  ): Promise<CoreWorktreeRemovalAdmissionCheckResult>;
}

async function readBoundedTextFile(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > REMOVAL_ADMISSION_FILE_MAX_BYTES) {
      throw new Error('Archive metadata file exceeds bounds or is not a file.');
    }
    return await handle.readFile({ encoding: 'utf8' });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function hasGitPointer(checkoutPath: string): Promise<boolean> {
  try {
    await lstat(join(checkoutPath, '.git'));
    return true;
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return false;
    }
    throw error;
  }
}

async function isFilesOnlyRestoreGitless(
  checkoutPath: string,
  workspaceType: 'single-repo' | 'multi-repo',
): Promise<boolean> {
  if (await hasGitPointer(checkoutPath)) return false;
  if (workspaceType === 'single-repo') return true;
  const repoNames = await readdir(join(checkoutPath, 'repos')).catch(
    (error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const repoPointers = await Promise.all(
    repoNames.map((name) => hasGitPointer(join(checkoutPath, 'repos', name))),
  );
  return !repoPointers.some(Boolean);
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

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
    typeof value.comparisonBaseCommit === 'string' &&
    GIT_OBJECT_ID_RE.test(value.comparisonBaseCommit) &&
    typeof value.headCommit === 'string' &&
    GIT_OBJECT_ID_RE.test(value.headCommit) &&
    typeof value.indexSnapshotCommit === 'string' &&
    GIT_OBJECT_ID_RE.test(value.indexSnapshotCommit) &&
    typeof value.worktreeSnapshotCommit === 'string' &&
    GIT_OBJECT_ID_RE.test(value.worktreeSnapshotCommit) &&
    typeof value.snapshotRef === 'string' &&
    value.snapshotRef.length > 0 &&
    (value.attributePolicy === undefined ||
      value.attributePolicy === 'ignore-in-tree-attributes')
  );
}

function isGitChanges(value: unknown): boolean {
  if (!isRecord(value) || !isIsoDate(value.capturedAt)) return false;
  if (value.status === 'unavailable') return true;
  return (
    value.status === 'complete' &&
    [value.fileCount, value.insertions, value.deletions].every(
      (count) =>
        typeof count === 'number' && Number.isInteger(count) && count >= 0,
    ) &&
    Array.isArray(value.repositories) &&
    value.repositories.every(
      (repository) =>
        isRecord(repository) &&
        typeof repository.repoId === 'string' &&
        repository.repoId.length > 0 &&
        typeof repository.repoName === 'string' &&
        repository.repoName.length > 0 &&
        [
          repository.fileCount,
          repository.insertions,
          repository.deletions,
        ].every(
          (count) =>
            typeof count === 'number' && Number.isInteger(count) && count >= 0,
        ),
    )
  );
}

function isArchivedPullRequestMetadata(value: unknown): boolean {
  if (
    !isRecord(value) ||
    typeof value.number !== 'number' ||
    !Number.isInteger(value.number) ||
    value.number <= 0 ||
    typeof value.url !== 'string' ||
    typeof value.title !== 'string' ||
    value.title.trim().length === 0 ||
    (value.state !== 'open' &&
      value.state !== 'draft' &&
      value.state !== 'closed' &&
      value.state !== 'merged') ||
    (value.baseRefName !== undefined &&
      (typeof value.baseRefName !== 'string' ||
        value.baseRefName.trim().length === 0)) ||
    !isIsoDate(value.updatedAt)
  ) {
    return false;
  }
  try {
    const url = new URL(value.url);
    const path = /^\/[^/]+\/[^/]+\/pull\/([1-9][0-9]*)$/.exec(url.pathname);
    return (
      url.protocol === 'https:' &&
      url.host === 'github.com' &&
      url.username === '' &&
      url.password === '' &&
      path?.[1] === String(value.number)
    );
  } catch {
    return false;
  }
}

function isPullRequestRepositoryCapture(
  value: unknown,
): value is { readonly repoId: string; readonly repoName: string } {
  if (
    !isRecord(value) ||
    typeof value.repoId !== 'string' ||
    value.repoId.length === 0 ||
    typeof value.repoName !== 'string' ||
    value.repoName.length === 0
  ) {
    return false;
  }
  if (value.status === 'unavailable') {
    return !Object.prototype.hasOwnProperty.call(value, 'pullRequest');
  }
  return (
    value.status === 'complete' &&
    Object.prototype.hasOwnProperty.call(value, 'pullRequest') &&
    (value.pullRequest === null ||
      isArchivedPullRequestMetadata(value.pullRequest))
  );
}

function isPullRequestCapture(
  value: unknown,
  repositories: readonly ArchivedGitRepositoryState[],
): boolean {
  if (
    !isRecord(value) ||
    !isIsoDate(value.capturedAt) ||
    !Array.isArray(value.repositories) ||
    !value.repositories.every(isPullRequestRepositoryCapture)
  ) {
    return false;
  }
  const repositoriesById = new Map(
    repositories.map((repository) => [repository.repoId, repository]),
  );
  const capturedIds = value.repositories.map((repository) => repository.repoId);
  return (
    new Set(capturedIds).size === capturedIds.length &&
    capturedIds.length === repositories.length &&
    value.repositories.every(
      (repository) =>
        repositoriesById.get(repository.repoId)?.repoName ===
        repository.repoName,
    )
  );
}

function isTeardownJournal(
  value: unknown,
): value is ArchivedGitTeardownJournal {
  const isBranchDeletionList = (candidate: unknown): boolean =>
    candidate === undefined ||
    (Array.isArray(candidate) &&
      candidate.every(
        (deletion) =>
          isRecord(deletion) &&
          typeof deletion.repoId === 'string' &&
          deletion.repoId.length > 0 &&
          typeof deletion.referenceRepoPath === 'string' &&
          isAbsolute(deletion.referenceRepoPath) &&
          typeof deletion.repositoryIdentity === 'string' &&
          isAbsolute(deletion.repositoryIdentity) &&
          typeof deletion.branchName === 'string' &&
          deletion.branchName.length > 0 &&
          typeof deletion.expectedTip === 'string' &&
          GIT_OBJECT_ID_RE.test(deletion.expectedTip) &&
          (deletion.mode === undefined ||
            deletion.mode === 'force' ||
            deletion.mode === 'merged-only'),
      ));
  return (
    isRecord(value) &&
    (value.phase === 'quarantine-pending' || value.phase === 'verified') &&
    typeof value.canonicalPath === 'string' &&
    typeof value.quarantinePath === 'string' &&
    isAbsolute(value.canonicalPath) &&
    isAbsolute(value.quarantinePath) &&
    isIsoDate(value.enteredAt) &&
    (value.quarantineIdentity === undefined ||
      (isRecord(value.quarantineIdentity) &&
        typeof value.quarantineIdentity.dev === 'number' &&
        typeof value.quarantineIdentity.ino === 'number' &&
        typeof value.quarantineIdentity.birthtimeMs === 'number')) &&
    isBranchDeletionList(value.branchDeletionTargets) &&
    isBranchDeletionList(value.pendingBranchDeletions) &&
    (value.branchDeletionMode === undefined ||
      value.branchDeletionMode === 'force' ||
      value.branchDeletionMode === 'merged-only') &&
    (value.preserveBranches === undefined || value.preserveBranches === true) &&
    (value.workspaceRootPayload === undefined ||
      (value.phase === 'verified' &&
        isRecord(value.workspaceRootPayload) &&
        typeof value.workspaceRootPayload.digest === 'string' &&
        /^[0-9a-f]{64}$/.test(value.workspaceRootPayload.digest) &&
        Array.isArray(value.workspaceRootPayload.standaloneRepoIds) &&
        value.workspaceRootPayload.standaloneRepoIds.length > 0 &&
        new Set(value.workspaceRootPayload.standaloneRepoIds).size ===
          value.workspaceRootPayload.standaloneRepoIds.length &&
        value.workspaceRootPayload.standaloneRepoIds.every(
          (repoId) =>
            typeof repoId === 'string' &&
            repoId.length > 0 &&
            repoId !== '.' &&
            repoId !== '..' &&
            !repoId.includes('/') &&
            !repoId.includes('\\') &&
            !repoId.includes('\0'),
        )))
  );
}

function isStagedDescriptor(
  value: unknown,
): value is ArchivedGitStagedDescriptor {
  if (
    !isRecord(value) ||
    (value.version !== 1 && value.version !== 2) ||
    (value.status !== 'capturing' && value.status !== 'ready') ||
    !Array.isArray(value.repositories) ||
    !value.repositories.every(isGitRepositoryState) ||
    (value.teardown !== undefined && !isTeardownJournal(value.teardown))
  ) {
    return false;
  }
  return (
    (value.status === 'capturing' &&
      value.gitChanges === undefined &&
      value.pullRequestMetadata === undefined) ||
    (value.status === 'ready' &&
      isGitChanges(value.gitChanges) &&
      isPullRequestCapture(value.pullRequestMetadata, value.repositories))
  );
}

function isPrePullRequestReadyDescriptor(value: unknown): value is {
  readonly version: 1 | 2;
  readonly status: 'ready';
  readonly repositories: readonly ArchivedGitRepositoryState[];
  readonly teardown?: ArchivedGitTeardownJournal;
} {
  return (
    isRecord(value) &&
    (value.version === 1 || value.version === 2) &&
    value.status === 'ready' &&
    Array.isArray(value.repositories) &&
    value.repositories.every(isGitRepositoryState) &&
    isGitChanges(value.gitChanges) &&
    value.pullRequestMetadata === undefined &&
    (value.teardown === undefined || isTeardownJournal(value.teardown))
  );
}

function archivedGitStateVersion(
  repositories: readonly ArchivedGitRepositoryState[],
): 1 | 2 {
  return repositories.some(
    (repository) => repository.attributePolicy === 'ignore-in-tree-attributes',
  )
    ? 2
    : 1;
}

function validateRepoId(repoId: string): void {
  if (
    repoId !== SINGLE_REPO_USAGE_REPO_ID &&
    repoId !== WORKSPACE_ROOT_REPO_ID
  ) {
    validateId(repoId, 'repoId');
  }
}

function isArchivedContainerSnapshotRef(
  workspaceId: string,
  containerId: string,
  repoId: string,
  ref: string,
): boolean {
  validateId(workspaceId, 'workspaceId');
  validateId(containerId, 'containerId');
  validateRepoId(repoId);
  const prefix = `${ARCHIVE_REF_NAMESPACE}/${workspaceId}/${containerId}/`;
  if (ref === `${prefix}${repoId}`) return true;
  if (!ref.startsWith(`${prefix}__generations__/`)) return false;
  const suffix = ref.slice(`${prefix}__generations__/`.length).split('/');
  return (
    suffix.length === 2 &&
    GENERATION_UUID_V4_RE.test(suffix[0] ?? '') &&
    suffix[1] === repoId
  );
}

function quarantinePathFor(canonicalPath: string): string {
  return join(
    dirname(canonicalPath),
    `.${basename(canonicalPath)}.archive-quarantine`,
  );
}

function assertStateMatchesDefinitions(args: {
  readonly workspaceId: string;
  readonly containerId: string;
  readonly repositories: readonly ArchivedGitRepositoryState[];
  readonly definitions: readonly ArchivedRepositoryDefinition[];
  readonly allowAdditionalDefinitions?: boolean;
}): void {
  if (
    !args.allowAdditionalDefinitions &&
    args.repositories.length !== args.definitions.length
  ) {
    throw new Error(
      'The archived repository set no longer matches the project.',
    );
  }
  const byId = new Map(
    args.definitions.map((definition) => [definition.repoId, definition]),
  );
  const seen = new Set<string>();
  for (const repository of args.repositories) {
    if (seen.has(repository.repoId)) {
      throw new Error(`Duplicate archived repository id: ${repository.repoId}`);
    }
    seen.add(repository.repoId);
    const definition = byId.get(repository.repoId);
    if (
      !definition ||
      resolve(repository.referenceRepoPath) !== definition.referenceRepoPath ||
      repository.relativePath !== definition.relativePath ||
      !isArchivedContainerSnapshotRef(
        args.workspaceId,
        args.containerId,
        repository.repoId,
        repository.snapshotRef,
      )
    ) {
      throw new Error(
        `Archived repository ${repository.repoId} failed integrity validation.`,
      );
    }
  }
}

function capturedRepositoryDefinitions(
  definitions: readonly ArchivedRepositoryDefinition[],
  repositories: readonly ArchivedGitRepositoryState[],
): ArchivedRepositoryDefinition[] {
  const capturedRepoIds = new Set(
    repositories.map((repository) => repository.repoId),
  );
  return definitions.filter((definition) =>
    capturedRepoIds.has(definition.repoId),
  );
}

async function oneDefinitionPerCheckout(
  definitions: readonly ArchivedRepositoryDefinition[],
  members: readonly MemberCheckoutRepo[],
  includedRepoIds: readonly string[] | undefined,
  stagedRepoIds: ReadonlySet<string>,
): Promise<ArchivedRepositoryDefinition[]> {
  const byId = new Map(
    definitions.map((definition) => [definition.repoId, definition]),
  );
  const selected = new Set<string>();
  const root = byId.get(WORKSPACE_ROOT_REPO_ID);
  if (
    root &&
    (includedRepoIds ||
      (root.worktreeRepoPath && (await pathExists(root.worktreeRepoPath))))
  ) {
    selected.add(WORKSPACE_ROOT_REPO_ID);
  }
  const groups = includedRepoIds
    ? includedMemberCheckouts(members, includedRepoIds)
    : memberCheckouts(members);
  for (const group of groups) {
    let present = group.memberIds.find((id) => stagedRepoIds.has(id));
    const probe =
      present === undefined && (!includedRepoIds || group.memberIds.length > 1);
    for (const id of probe ? group.memberIds : []) {
      const candidatePath = byId.get(id)?.worktreeRepoPath;
      if (candidatePath && (await pathExists(candidatePath))) {
        present = id;
        break;
      }
    }
    const chosen = present ?? (includedRepoIds ? group.dirName : undefined);
    if (chosen) selected.add(chosen);
  }
  return definitions.filter((definition) => selected.has(definition.repoId));
}

function refused(worktreeId: string): CoreWorktreeRemovalAdmissionCheckResult {
  return {
    status: 'refused',
    worktreeId,
    reason: 'source-unavailable',
    message: WORKTREE_REMOVAL_SOURCE_UNAVAILABLE_MESSAGE,
  };
}

/**
 * Creates the read-only worktree removal source admission reader over
 * `dataRoot` and the daemon's read-only Git port.
 */
export function createWorktreeRemovalAdmissionReader(
  options: WorktreeRemovalAdmissionReaderOptions,
): WorktreeRemovalAdmissionReader {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const manifests = readers.manifest();
  const worktreeLists = readers.worktrees((row) => row);

  const archivedContainerDir = (
    workspaceId: string,
    containerId: string,
  ): string =>
    join(workspacesRoot, workspaceId, 'archived-containers', containerId);

  async function committedCreatedAt(
    workspaceId: string,
    containerId: string,
  ): Promise<string | undefined> {
    const raw = await readBoundedTextFile(
      join(archivedContainerDir(workspaceId, containerId), 'container.json'),
    );
    if (raw === null) return undefined;
    try {
      const manifest: unknown = JSON.parse(raw);
      if (!isRecord(manifest)) return undefined;
      return typeof manifest.createdAt === 'string'
        ? manifest.createdAt
        : undefined;
    } catch {
      return undefined;
    }
  }

  async function archivedContainerIdOfWorktree(
    workspaceId: string,
    worktree: W5WorktreeListRow,
  ): Promise<string> {
    for (const reference of worktreeSavedReferencesOfRow(worktree)) {
      if (!isValidId(reference)) continue;
      try {
        await lstat(archivedContainerDir(workspaceId, reference));
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
        continue;
      }
      if (reference === worktree.uuid || worktree.createdAt === undefined) {
        return reference;
      }
      const committed = await committedCreatedAt(workspaceId, reference);
      if (committed === undefined || committed === worktree.createdAt) {
        return reference;
      }
    }
    return worktree.uuid;
  }

  async function hasCommittedArchive(
    workspaceId: string,
    containerId: string,
    worktree: W5WorktreeListRow,
  ): Promise<boolean> {
    try {
      const raw = await readBoundedTextFile(
        join(archivedContainerDir(workspaceId, containerId), 'container.json'),
      );
      if (raw === null) return false;
      const manifest: unknown = JSON.parse(raw);
      if (!isRecord(manifest) || manifest.kind !== 'worktree') return false;
      const original = manifest.originalWorktree;
      return isRecord(original) && original.createdAt === worktree.createdAt;
    } catch {
      return false;
    }
  }

  async function readEffectiveMultiRepoConfig(
    config: WorkspaceConfigFile,
  ): Promise<WorkspaceConfigFile> {
    if (config.type !== 'multi-repo' || !config.sourceRepoPath) return config;
    const root = await referenceRepoRoot(
      config.sourceRepoPath,
      options.resolveReferenceRepoPath,
    );
    const verdict = await options.canopyJson.read(root);
    if (verdict.kind === 'invalid') throw new Error(verdict.message);
    if (
      verdict.kind === 'valid' &&
      Object.prototype.hasOwnProperty.call(verdict.file, 'repos')
    ) {
      return {
        ...config,
        repos: overlaySourceRepos(config, verdict.file).repos,
      };
    }
    return config;
  }

  async function resolveRepositoryDefinitionsWithMembers(args: {
    readonly config: WorkspaceConfigFile;
    readonly workspaceType: 'single-repo' | 'multi-repo';
    readonly worktreeRootPath?: string;
  }): Promise<{
    readonly definitions: ArchivedRepositoryDefinition[];
    readonly members: MemberCheckoutRepo[];
  }> {
    const canonicalRoot = args.worktreeRootPath
      ? resolve(args.worktreeRootPath)
      : undefined;
    if (args.workspaceType === 'single-repo') {
      if (args.config.type !== 'single-repo' || !args.config.repoPath) {
        throw new Error(
          'The archived worktree source repository is unavailable.',
        );
      }
      const resolvedRef = resolve(
        await referenceRepoRoot(
          args.config.repoPath,
          options.resolveReferenceRepoPath,
        ),
      );
      return {
        definitions: [
          {
            repoId: SINGLE_REPO_USAGE_REPO_ID,
            repoName: basename(resolvedRef),
            relativePath: '.',
            referenceRepoPath: resolvedRef,
            ...(canonicalRoot ? { worktreeRepoPath: canonicalRoot } : {}),
          },
        ],
        members: [],
      };
    }

    if (args.config.type !== 'multi-repo') {
      throw new Error('The archived worktree project type has changed.');
    }
    const effective = await readEffectiveMultiRepoConfig(args.config);
    const definitions: ArchivedRepositoryDefinition[] = [];
    if (effective.sourceRepoPath) {
      definitions.push({
        repoId: WORKSPACE_ROOT_REPO_ID,
        repoName: WORKSPACE_ROOT_REPO_NAME,
        relativePath: '.',
        referenceRepoPath: resolve(
          await referenceRepoRoot(
            effective.sourceRepoPath,
            options.resolveReferenceRepoPath,
          ),
        ),
        ...(canonicalRoot ? { worktreeRepoPath: canonicalRoot } : {}),
      });
    }
    for (const repo of effective.repos) {
      validateId(repo.id, 'repoId');
      definitions.push({
        repoId: repo.id,
        repoName: repo.name,
        relativePath: `repos/${repo.id}`,
        referenceRepoPath: resolve(repo.repoPath),
        ...(canonicalRoot
          ? { worktreeRepoPath: join(canonicalRoot, 'repos', repo.id) }
          : {}),
      });
    }
    return {
      definitions: definitions.sort((left, right) =>
        left.repoId.localeCompare(right.repoId),
      ),
      members: effective.repos.map((repo) => ({
        id: repo.id,
        repoPath: repo.repoPath,
      })),
    };
  }

  async function validatePinnedRepositories(
    repositories: readonly ArchivedGitRepositoryState[],
    signal: AbortSignal,
  ): Promise<void> {
    for (const repository of repositories) {
      const commits = [
        repository.comparisonBaseCommit,
        repository.headCommit,
        repository.indexSnapshotCommit,
        repository.worktreeSnapshotCommit,
      ];
      await Promise.all(
        commits.map(async (sha) => {
          const resolved = (
            await options.readGitRefObject(
              repository.referenceRepoPath,
              sha,
              signal,
            )
          ).trim();
          if (resolved !== sha) {
            throw new Error(`Pinned Git commit ${sha} is missing.`);
          }
        }),
      );
      const refValue = (
        await options.readGitRefObject(
          repository.referenceRepoPath,
          repository.snapshotRef,
          signal,
        )
      ).trim();
      if (refValue !== repository.worktreeSnapshotCommit) {
        throw new Error('Retained snapshot ref is missing or stale.');
      }
    }
  }

  async function readArchivedGitStagedDescriptor(args: {
    readonly workspaceId: string;
    readonly containerId: string;
    readonly config: WorkspaceConfigFile;
    readonly checkoutPath: string;
    readonly signal: AbortSignal;
  }): Promise<ArchivedGitStagedDescriptor | null> {
    const filePath = join(
      archivedContainerDir(args.workspaceId, args.containerId),
      'git-state.staged.json',
    );
    const contents = await readBoundedTextFile(filePath);
    if (contents === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      throw new Error('Invalid archived Git staged descriptor.');
    }
    if (isPrePullRequestReadyDescriptor(parsed)) {
      if (parsed.teardown) {
        if (
          args.config.type !== 'single-repo' &&
          args.config.type !== 'multi-repo'
        ) {
          throw new Error('The archived worktree project type has changed.');
        }
        const { definitions } = await resolveRepositoryDefinitionsWithMembers({
          config: args.config,
          workspaceType: args.config.type,
        });
        assertStateMatchesDefinitions({
          workspaceId: args.workspaceId,
          containerId: args.containerId,
          repositories: parsed.repositories,
          definitions,
          allowAdditionalDefinitions: args.config.type === 'multi-repo',
        });
        const canonicalPath = resolve(args.checkoutPath);
        if (
          resolve(parsed.teardown.canonicalPath) !== canonicalPath ||
          resolve(parsed.teardown.quarantinePath) !==
            quarantinePathFor(canonicalPath)
        ) {
          throw new Error(
            'Archived Git recovery paths failed integrity validation.',
          );
        }
        await validatePinnedRepositories(parsed.repositories, args.signal);
        return {
          version: archivedGitStateVersion(parsed.repositories),
          status: 'ready',
          repositories: parsed.repositories,
          teardown: parsed.teardown,
        };
      }
      return {
        version: archivedGitStateVersion(parsed.repositories),
        status: 'capturing',
        repositories: parsed.repositories,
      };
    }
    if (!isStagedDescriptor(parsed)) {
      throw new Error('Invalid archived Git staged descriptor.');
    }
    return parsed;
  }

  async function readConfiguredRecoveryCandidates(
    worktree: W5WorktreeListRow,
    config: WorkspaceConfigFile,
  ): Promise<RecoveryRepositoryCandidate[]> {
    if (config.type === 'single-repo') {
      return config.repoPath
        ? [
            {
              repoId: SINGLE_REPO_USAGE_REPO_ID,
              referenceRepoPath: config.repoPath,
              relativePath: '.',
            },
          ]
        : [];
    }
    const effective = await readEffectiveMultiRepoConfig(config);
    const includedRepoIds = worktree.includedRepoIds
      ? new Set(worktree.includedRepoIds)
      : null;
    return [
      ...(effective.sourceRepoPath
        ? [
            {
              repoId: WORKSPACE_ROOT_REPO_ID,
              referenceRepoPath: effective.sourceRepoPath,
              relativePath: '.',
            },
          ]
        : []),
      ...effective.repos
        .filter((repo) => !includedRepoIds || includedRepoIds.has(repo.id))
        .map((repo) => ({
          repoId: repo.id,
          referenceRepoPath: repo.repoPath,
          relativePath: `repos/${repo.id}`,
        })),
    ];
  }

  async function selectArchivedGitCaptureSourceRepositories(args: {
    readonly workspaceId: string;
    readonly containerId: string;
    readonly workspaceType: 'single-repo' | 'multi-repo';
    readonly canonicalPath: string;
    readonly config: WorkspaceConfigFile;
    readonly worktree: W5WorktreeListRow;
    readonly staged: ArchivedGitStagedDescriptor | null;
  }): Promise<string[]> {
    const resolved = await resolveRepositoryDefinitionsWithMembers({
      config: args.config,
      workspaceType: args.workspaceType,
      worktreeRootPath: args.canonicalPath,
    });
    let definitions = resolved.definitions;
    if (args.workspaceType === 'multi-repo') {
      const includedRepoIds = args.worktree.includedRepoIds;
      if (!includedRepoIds && args.staged?.status === 'ready') {
        definitions = capturedRepositoryDefinitions(
          definitions,
          args.staged.repositories,
        );
      } else {
        definitions = await oneDefinitionPerCheckout(
          definitions,
          resolved.members,
          includedRepoIds,
          new Set(
            args.staged?.status === 'ready'
              ? args.staged.repositories.map((repository) => repository.repoId)
              : [],
          ),
        );
      }
    }
    if (definitions.length === 0) {
      throw new Error(
        'The worktree has no configured repositories to archive.',
      );
    }
    if (args.staged?.status === 'ready') {
      assertStateMatchesDefinitions({
        workspaceId: args.workspaceId,
        containerId: args.containerId,
        repositories: args.staged.repositories,
        definitions,
      });
    }
    return definitions.map((definition) => definition.referenceRepoPath);
  }

  async function readArchiveSourceRepositories(args: {
    readonly workspaceId: string;
    readonly worktree: W5WorktreeListRow;
    readonly expectedKind: 'single-repo' | 'multi-repo';
    readonly configAuthority: 'ok' | 'absent' | 'unreadable';
    readonly config: WorkspaceConfigFile;
    readonly checkoutRoot: string;
    readonly signal: AbortSignal;
  }): Promise<string[] | null> {
    if (
      (args.configAuthority === 'ok' ? args.config.type : args.expectedKind) !==
      args.expectedKind
    ) {
      return [];
    }
    const containerId = await archivedContainerIdOfWorktree(
      args.workspaceId,
      args.worktree,
    );
    if (await hasCommittedArchive(args.workspaceId, containerId, args.worktree))
      return [];
    const checkout = resolve(
      join(
        workspacesRoot,
        args.workspaceId,
        args.checkoutRoot,
        worktreeCheckoutNameOfRow(args.worktree),
      ),
    );
    let staged: ArchivedGitStagedDescriptor | null;
    try {
      staged = await readArchivedGitStagedDescriptor({
        workspaceId: args.workspaceId,
        containerId,
        config: args.config,
        checkoutPath: checkout,
        signal: args.signal,
      });
    } catch {
      if (args.signal.aborted) throw canopyCancelledError();
      return null;
    }
    const stagedPaths = (staged?.repositories ?? []).map(
      (repository) => repository.referenceRepoPath,
    );
    const capturesGit = staged
      ? staged.status === 'ready' ||
        staged.teardown !== undefined ||
        (await pathExists(checkout))
      : (await pathExists(checkout)) &&
        (args.worktree.restoredFromFilesOnlyArchiveId === undefined ||
          !(await isFilesOnlyRestoreGitless(checkout, args.expectedKind)));
    if (capturesGit) {
      if (args.configAuthority !== 'ok') return null;
      let captured: string[];
      try {
        captured = await selectArchivedGitCaptureSourceRepositories({
          workspaceId: args.workspaceId,
          containerId,
          workspaceType: args.expectedKind,
          canonicalPath: checkout,
          config: args.config,
          worktree: args.worktree,
          staged,
        });
      } catch {
        if (args.signal.aborted) throw canopyCancelledError();
        return null;
      }
      if (staged?.status === 'ready' || !staged?.teardown) {
        return [...captured, ...stagedPaths];
      }
    }
    if (args.expectedKind === 'single-repo') {
      return args.config.repoPath
        ? [args.config.repoPath, ...stagedPaths]
        : null;
    }
    const candidates = await readConfiguredRecoveryCandidates(
      args.worktree,
      args.config,
    ).catch((): RecoveryRepositoryCandidate[] => []);
    return [
      ...candidates.map((candidate) => candidate.referenceRepoPath),
      ...stagedPaths,
    ];
  }

  return {
    async check(
      params,
      signal,
    ): Promise<CoreWorktreeRemovalAdmissionCheckResult> {
      const { workspaceId, worktreeIds, expectedKind } = params;
      if (worktreeIds.length === 0) return { status: 'admitted' };
      if (signal.aborted) throw canopyCancelledError();

      const manifest = await manifests.read(workspaceId);
      const { authority: configAuthority, config } =
        options.normalizer.normalizeWorkspaceConfig(manifest);
      const kind =
        configAuthority === 'ok' ? config.type : (expectedKind ?? config.type);
      if (kind === 'cowork') return { status: 'admitted' };
      const checkoutRoot = worktreeCheckoutRootOfManifest(
        manifest.authority === 'ok' ? manifest.document : {},
      );

      const list = await worktreeLists.read(workspaceId);
      const rows = list.authority === 'ok' ? list.worktrees : [];
      const listUnreadableOrPartial =
        list.authority === 'unreadable' ||
        (list.authority === 'ok' && !list.complete);

      const available = new Set<string>();
      for (const worktreeId of worktreeIds) {
        if (signal.aborted) throw canopyCancelledError();
        const target = rows.find((row) => row.uuid === worktreeId);
        if (!target) {
          if (listUnreadableOrPartial) return refused(worktreeId);
          continue;
        }
        let sources: string[] | null;
        try {
          sources = await readArchiveSourceRepositories({
            workspaceId,
            worktree: target,
            expectedKind: kind,
            configAuthority,
            config,
            checkoutRoot,
            signal,
          });
        } catch (error) {
          if (signal.aborted) throw canopyCancelledError();
          void error;
          return refused(worktreeId);
        }
        if (sources === null) return refused(worktreeId);
        for (const referenceRepoPath of sources.map((source) =>
          resolve(source),
        )) {
          if (available.has(referenceRepoPath)) continue;
          if (signal.aborted) throw canopyCancelledError();
          try {
            await options.probeGitCommonDir(referenceRepoPath, signal);
          } catch {
            if (signal.aborted) throw canopyCancelledError();
            return refused(worktreeId);
          }
          available.add(referenceRepoPath);
        }
      }
      return { status: 'admitted' };
    },
  };
}

/** `core.worktree.removalAdmission.check` for the launching desktop's proven peer. */
export function createCoreWorktreeRemovalAdmissionModule(
  reader: WorktreeRemovalAdmissionReader,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.worktree.removalAdmission',
    plane: 'core',
    definitions: {
      queries: CORE_WORKTREE_REMOVAL_ADMISSION_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.worktree.removalAdmission.check': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop checks worktree removal admission.',
            );
          }
          if (!isValidId(params.workspaceId)) {
            throw canopyInvalidArgumentError(
              'Invalid workspaceId: must be lowercase alphanumeric with hyphens',
            );
          }
          for (let index = 0; index < params.worktreeIds.length; index += 1) {
            const worktreeId = params.worktreeIds[index];
            if (worktreeId === undefined || !isValidId(worktreeId)) {
              throw canopyInvalidArgumentError(
                `Invalid worktreeIds[${index}]: must be lowercase alphanumeric with hyphens`,
              );
            }
          }
          if (context.signal.aborted) throw canopyCancelledError();
          const result = await reader.check(params, context.signal);
          if (context.signal.aborted) throw canopyCancelledError();
          return result;
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
