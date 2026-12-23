import type { WorktreeRemovalCoordinator } from './safe-worktree-removal';
import { selectGitDefaultBranch } from './default-branch';
import {
  isGitBranchNameFree,
  selectAvailableGitBranchName,
} from './branch-writes';
import { addGitWorktree } from './worktree-writes';
import { readGitHeadState } from './head-state';
import type {
  WorkerGitWorktreeScope,
  WorkerGitWorktreeWriteHost,
} from './worker-git-worktree-writes';
import type { WorkerGitFactsHost } from './worker-git-facts';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  lstat,
  readdir,
  readFile,
  realpath,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isValidId } from '../identifiers';
import { codeReviewStatePath } from '../review/state-read';
import type { ConfinedWindowReader } from '../bounded-file-reader';
import { addGitWorktreeWithMode } from './worktree-add-modes';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import {
  isSafeActivityRelativePath,
  readWorkerActivityFileDiff,
  readWorkerActivityTurnFileDiff,
  type RecordedActivityFileDiffHost,
} from './worker-activity-file-diff';
import { gitCommonDirKey } from './git-common-dir-key';
import { isUnreadablePathError } from '../filesystem/unreadable-path-error';
import type {
  CanopyWorkspaceScope,
  WorkerGitExecutableIssue,
  WorkerGitExecutableSource,
  WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';
import {
  LINUX_SYSTEM_GIT_PATH,
  getGitExecutableDetectionMode,
  getGitExecutableRequirement,
} from '@canopy/protocol/git-executable';
import { isExplicitWorktreeBaseBranch } from '@canopy/protocol/remote-control/shell';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import {
  classifyPersistedWorkspaceOwner,
  normalizeUuid,
} from '@canopy/protocol/workspace-owner';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceFileRead,
  type WorkspaceWorktreeReadRow,
} from '../workspace/read-formats';
import { parseGitWorktreeListPorcelain } from './branch-list';
import { worktreeCheckoutsRootOf } from '../workspace/worktree-checkout-location';
import {
  GitBranchWriteInterrupted,
  parseGitCheckedOutBranches,
  type GitBranchDeletePort,
  type GitBranchWritePort,
} from './branch-writes';
import type { GitDefaultBranchFacts } from './default-branch';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  GitRepositoryReadError,
  type GitExecutableSelectionFacts,
  type GitRepositoryReader,
  type GitRepositoryReadInvocation,
} from './repository-reads';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  GitRepositoryWriteError,
  gitWriteExitError,
  gitWriteOperationError,
  requestsGitCredentialSignIn,
  type GitRepositoryWrite,
  type GitRepositoryWriteFailureCode,
  type GitRepositoryWriteOutput,
  type GitRepositoryWritePort,
} from './repository-writes';
import {
  WorkerGitScopeError,
  type WorkerGitBranchListHost,
} from './worker-git-branch-list';
import type { WorkerGitBranchWriteHost } from './worker-git-branch-writes';
import { createRecordedWorkerGitCommitPushHost } from './recorded-worker-git-commit-push-host';
import type { WorkerGitCommitPushHost } from './worker-git-commit-push';
import type { WorkerGitMergeHost } from './worker-git-merge';
import {
  GitCheckoutWriteRefusal,
  type WorkerGitCheckoutWriteHost,
} from './worker-git-checkout-writes';
import type {
  createRepoShadowManager,
  RepoShadowManagerOptions,
} from './repo-shadow/repo-shadow-manager';
import type { WorkerGitRepoShadowHost } from './repo-shadow/worker-git-repo-shadow';
import { createRecordedRepoShadowHost } from './repo-shadow/recorded-worker-git-repo-shadow-host';
import {
  createDaemonGitActionCancellationRegistry,
  type DaemonGitActionCancellationRegistry,
} from './git-action-cancellation';
import { parseGitBranchName } from './ref-name';
import { createRecordedWorkerGitSyncHost } from './recorded-worker-git-sync-host';
import type { WorkerGitSyncWriteHost } from './worker-git-sync-writes';
import type {
  WorkerGitExecutableHost,
  WorkerGitExecutableObservation,
} from './worker-git-executable';
import { estimateGitUntrackedChanges } from './untracked-estimate';
import {
  worktreeCheckoutName,
  worktreeCheckoutNameOfRow,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import { daemonReviewFingerprintReader } from '../review/daemon-fingerprint-reader';
import type { ReviewFingerprintReader } from '../review/fingerprint';
import type { WorkerGitDiffHost } from './worker-git-diff';
import {
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
} from '../workspace/member-checkouts';
import type { WorkerGitRemoteHost } from './worker-git-remote-get';
import type { WorkerGitWorktreeHealthHost } from './worker-git-worktree-health';
import type {
  WorktreeHealthPathKind,
  WorktreeHealthRepoEntry,
  WorktreeHealthRow,
  WorktreeHealthSources,
} from './worktree-health';

/** The reads these hosts make outside Git; Node's by default. */
export interface WorkerGitRecordFiles {
  readRecord(this: void, absolutePath: string): Promise<WorkspaceFileRead>;
  readText(this: void, absolutePath: string): Promise<string>;
  stat(this: void, absolutePath: string): Promise<WorktreeHealthPathKind>;
  lstat(this: void, absolutePath: string): Promise<WorktreeHealthPathKind>;
  readDirectory(
    this: void,
    absolutePath: string,
  ): Promise<readonly { name: string; isDirectory(): boolean }[]>;
  realpath(this: void, absolutePath: string): Promise<string>;
  unlink(this: void, absolutePath: string): Promise<void>;
}

export interface RecordedWorkerGitHostsOptions {
  /** The canonical data root whose workspace records select repositories. */
  readonly dataRoot: string;
  /** The verified authority the hosts serve; no target is served (D7). */
  readonly authorityId: string;
  /** The execution target whose records the hosts read. */
  readonly recordsTargetId: string;
  /** The host's Node.js platform and architecture, for executable status. */
  readonly os: string;
  readonly arch: string;
  /** Read-only repository reads and selection from the one Git read host. */
  readonly git: GitRepositoryReader;
  /**
   * The branch write commands, from the one Git write host. Absent, every
   * branch change fails as Git unavailable before any command runs.
   */
  readonly writes?: GitRepositoryWritePort;
  readonly worktreeRemoval?: WorktreeRemovalCoordinator;
  readonly files?: Partial<WorkerGitRecordFiles>;
  readonly now?: () => Date;
  /** CAN-9912: the daemon's one writer of a branch list's remote default. */
  readonly remoteDefaultEffect?: WorkerGitBranchListHost<RecordedGitRepository>['remoteDefaultEffect'];
  /** Shared Git action cancellation registry wired into the daemon write chain. */
  readonly actionCancellation?: DaemonGitActionCancellationRegistry;
  /**
   * CAN-9912: the repository shadow single writer, which only core-daemon
   * composes. Without it the shadow operations are capability_unavailable,
   * and a host that never serves them never loads the manager.
   */
  readonly repoShadowManager?: typeof createRepoShadowManager;
  /** Tests only: repository shadow pin clocks and limits. */
  readonly repoShadowPinTiming?: Pick<
    RepoShadowManagerOptions,
    | 'now'
    | 'monotonic'
    | 'pinTtlMs'
    | 'pinMaxMs'
    | 'pinQueueWaitMs'
    | 'pinPrepareMs'
  >;
  /** Windows handle-anchored confined file reader for working-tree diff reads. */
  readonly windowsFs?: () => ConfinedWindowReader;
}

/** A repository location and the recorded roots its Git output may name. */
export interface RecordedGitRepository {
  readonly path: string;
  readonly recorded: readonly string[];
  /** A multi-repo member's checkout under `repos/`. */
  readonly member?: true;
}

export interface RecordedGitWorktree {
  readonly record: RecordedGitWorkspace;
  readonly worktreeId: string;
  readonly worktreePath: string;
}

/** CAN-10304: an existing branch's facts for a create's admission. */
export interface RecordedExistingBranchFacts {
  readonly local: boolean;
  readonly remote: boolean;
  /** False when the fetch failed and the refs read are the ones it had. */
  readonly originRefreshed: boolean;
  /** The checkout that has the branch checked out, if any. */
  readonly checkedOutAt?: string;
}

/** CAN-10304: a resolved base: the branch tracked and where Git starts. */
export interface RecordedCreateBase {
  readonly trackedBranch: string;
  readonly startPoint: string;
}

export interface RecordedWorkerGitHosts {
  /**
   * The resolved Git common directory of the repository the scope's records
   * name (CAN-9221): the key the daemon serializes that repository's Git
   * writes under. Reads records and the repository's `.git` only.
   */
  readonly repositoryKey: (
    scope: WorkerGitRecordedRepositoryScope,
  ) => Promise<string>;
  readonly worktreeWrite: WorkerGitWorktreeWriteHost;
  /**
   * CAN-10303: whether `branch` is local or on `origin` in the repository
   * `worktreeWrite`'s add for `scope` runs in, after the add's fetch, and
   * whether that fetch refreshed origin (CAN-10906).
   */
  readonly addBranchFacts: (
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
  ) => Promise<{
    readonly local: boolean;
    readonly remote: boolean;
    readonly originRefreshed: boolean;
  }>;
  /**
   * CAN-10303: whether `path` is a registered worktree of the repository
   * `worktreeWrite`'s add for `scope` runs in.
   */
  readonly checkoutRegistered: (
    scope: WorkerGitWorktreeScope,
    path: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * CAN-10304: the desktop's `isBranchNameAvailable` in the repository
   * `worktreeWrite`'s add for `scope` runs in: a valid branch name, no local
   * branch of that name, and no ref hierarchy conflict. Origin is not read.
   */
  readonly isBranchNameAvailable: (
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * CAN-10304: the desktop's `validateBranchName` in the repository
   * `worktreeWrite`'s add for `scope` runs in: `git check-ref-format
   * --branch`, and never an option-shaped name.
   */
  readonly isValidBranchName: (
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * CAN-10304: the desktop's existing-branch facts for a create, in the
   * repository an add for `scope` runs in. After a bounded `fetch origin`
   * (a failure keeps the refs it has), whether `branch` is local or on
   * origin, and the checkout that holds it. Admission reads, not effects.
   * `fetch: false` reads the refs as they are (a suggested branch's
   * checked-out check, which the desktop makes without fetching).
   */
  readonly existingBranchFacts: (
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
    options?: { readonly fetch?: boolean },
  ) => Promise<RecordedExistingBranchFacts>;
  /**
   * CAN-10304: the desktop's `resolveBaseBranch` for the forms the daemon
   * create serves: a local branch, `origin/<name>`, or a branch only origin
   * has, fetching as the desktop does. `origin-missing` is an `origin/`
   * base origin lacks; `unsupported` is every other form (a commit ID, a
   * `refs/` name, a tag, an explicit `local:`/`remote:` base), which the
   * caller resolves in process.
   */
  readonly resolveBase: (
    scope: WorkerGitWorktreeScope,
    baseBranch: string,
    context: CanopyHandlerContext,
  ) => Promise<RecordedCreateBase | 'origin-missing' | 'unsupported'>;
  readonly branchList: WorkerGitBranchListHost<RecordedGitRepository>;
  readonly branchWrite: WorkerGitBranchWriteHost<
    RecordedGitRepository,
    RecordedBranchRepository
  >;
  /** `worker.git.fetch` and `worker.git.pull`, on the branch writes' checkouts. */
  readonly syncWrite: WorkerGitSyncWriteHost<RecordedGitRepository>;
  readonly commitPush: WorkerGitCommitPushHost<RecordedGitRepository>;
  readonly mergeWrite: WorkerGitMergeHost<RecordedGitRepository>;
  readonly checkoutWrite: WorkerGitCheckoutWriteHost<
    RecordedGitCheckoutTarget,
    RecordedGitRepository
  >;
  readonly actionCancellation: DaemonGitActionCancellationRegistry;
  /** The repository shadow single writer (CAN-9912). */
  readonly repoShadow: WorkerGitRepoShadowHost;
  readonly remote: WorkerGitRemoteHost<string>;
  readonly worktreeHealth: WorkerGitWorktreeHealthHost<RecordedGitWorktree>;
  readonly executable: WorkerGitExecutableHost;
  /** Changed files only: no patch reads, so `paths` is refused (CAN-4103). */
  readonly diff: WorkerGitDiffHost<string>;
  /** The CAN-6803 merge-base and publication facts. */
  readonly facts: WorkerGitFactsHost<RecordedGitRepository>;
  /** The repositories and reads `core.review.get` serves from (CAN-8939). */
  readonly review: RecordedReviewHost;
  /** The worker-side file diff reads `core.worktree.activity*Diff.get` serve from (CAN-9912). */
  readonly activityFileDiff: RecordedActivityFileDiffHost;
}

/** One repository a review covers, with the base branch its row tracks. */
export interface RecordedReviewRepository {
  readonly repoId: string;
  readonly repoPath: string;
  /** Null when the worktree row tracks no base for it. */
  readonly trackedBaseBranch: string | null;
}

/** A listed worktree's review state file and repositories, from its records. */
export interface RecordedReviewWorktree {
  /** `<workspace>/worktree-data/<row's storage key>/code-review.json`. */
  readonly statePath: string;
  readonly repos: readonly RecordedReviewRepository[];
}

/**
 * The daemon's review host (CAN-8939). The state file and every repository
 * come from the data root's own records, by the worktree row, never from a
 * request path. The repositories are Electron main's `listReviewRepos`:
 * a single-repo worktree's checkout as `default`, else the worktree health
 * check's listing, which is main's.
 */
export interface RecordedReviewHost {
  resolve(
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    context: CanopyHandlerContext,
  ): Promise<RecordedReviewWorktree>;
  /** The fingerprint's reads, with this request's signal and environment. */
  fingerprintReader(context: CanopyHandlerContext): ReviewFingerprintReader;
}

/** Electron main's repository id for a single-repo worktree's review. */
const SINGLE_REPO_REVIEW_ID = 'default';

/** A tracked base branch, as main reads it: an empty one is none. */
function trackedBase(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** A repository a workspace record names. */
export interface RecordedGitRepo {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string | null;
}

/** One tracked workspace's record, as these hosts read it. */
/** A recorded checkout plus its workspace/worktree storage key for turn-diff refs. */
export interface RecordedGitCheckoutTarget extends RecordedGitRepository {
  readonly workspaceId: string;
  readonly storageKey: string;
}

/** A recorded repository a branch delete runs in, with its workspace record. */
export interface RecordedBranchRepository {
  readonly path: string;
  readonly record: RecordedGitWorkspace;
}

export interface RecordedGitWorkspace {
  readonly workspaceId: string;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly base: string;
  /** The directory the manifest records for every worktree checkout. */
  readonly checkoutsRoot: string;
  readonly repoPath: string | null;
  readonly sourceRepoPath: string | null;
  readonly repos: readonly RecordedGitRepo[];
}

async function readRecordFile(
  absolutePath: string,
): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(absolutePath, 'utf8') };
  } catch (error) {
    return {
      state:
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'ENOENT'
          ? 'absent'
          : 'unreadable',
    };
  }
}

/** The record files a recorded host uses unless its options replace them. */
export const NODE_FILES: WorkerGitRecordFiles = {
  readRecord: readRecordFile,
  readText: (absolutePath) => readFile(absolutePath, 'utf8'),
  stat: (absolutePath) => stat(absolutePath),
  lstat: (absolutePath) => lstat(absolutePath),
  readDirectory: (absolutePath) =>
    readdir(absolutePath, { withFileTypes: true }),
  realpath: (absolutePath) => realpath(absolutePath),
  // eslint-disable-next-line admitted-writers/no-unadmitted-write -- only unlinks confined untracked worktree checkout files, never code_review_state under worktree-data; remove when review host moves out of recorded-worker-git-hosts.
  unlink: (absolutePath) => unlink(absolutePath),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The scope reader's workspace, worktree and repository id rule: the id
 * charset, at most 512 characters. Worktree create keeps an add in process
 * for a workspace whose recorded ids fail it (CAN-9221).
 */
export function isRecordedId(value: unknown): value is string {
  return isValidId(value) && value.length <= 512;
}
const safeId = isRecordedId;

const invalid = (message: string): WorkerGitScopeError =>
  new WorkerGitScopeError('invalid', message);
const unresolved = (): WorkerGitScopeError =>
  new WorkerGitScopeError(
    'unsupported',
    'The selected scope cannot be resolved from trusted workspace records.',
  );

/** A recorded location Git can run in: absolute, without NUL. */
function usablePath(value: unknown): string | null {
  return typeof value === 'string' &&
    value !== '' &&
    isAbsolute(value) &&
    !value.includes('\0')
    ? resolve(value)
    : null;
}

const firstLine = (output: string): string => output.trim();

/** A `refs/heads/<b>` or `refs/remotes/origin/<b>` ref as the catalog read names it; else null. */
function catalogBranchOf(
  ref: string,
): { readonly branch: string; readonly remote: boolean } | null {
  if (ref.startsWith('refs/heads/') && ref.length > 'refs/heads/'.length)
    return { branch: ref.slice('refs/heads/'.length), remote: false };
  if (
    ref.startsWith('refs/remotes/origin/') &&
    ref.length > 'refs/remotes/origin/'.length
  )
    return { branch: ref.slice('refs/remotes/origin/'.length), remote: true };
  return null;
}

/** The request's signal and forwarded environment, for each Git read it makes. */
function invocationOf({
  signal,
  execution,
}: CanopyHandlerContext): GitRepositoryReadInvocation {
  return { signal, environment: execution?.childEnvironment };
}

const CANCELLED_MESSAGE = 'The operation was cancelled.';

const UNAVAILABLE_WRITES: GitRepositoryWritePort = Object.freeze({
  run: () => Promise.reject(new GitRepositoryWriteError('git_unavailable')),
});

/** Write-host failures that mean no Git ran: the change is unavailable. */
const UNAVAILABLE_WRITE_CODES: ReadonlySet<GitRepositoryWriteFailureCode> =
  new Set(['stopped', 'git_unavailable']);

/**
 * Worktree-list failures in which Git itself answered, or printed past the
 * 8 MiB the desktop's runner also refuses, or the host refused its fixed
 * input or startup environment: retrying cannot change them.
 */
const BEST_EFFORT_READ_CODES: ReadonlySet<GitRepositoryReadError['code']> =
  new Set([
    'exit_status',
    'invalid_request',
    'environment_invalid',
    'output_limit',
  ]);

type RecordOptions = Pick<
  RecordedWorkerGitHostsOptions,
  'dataRoot' | 'authorityId' | 'recordsTargetId' | 'files'
>;

interface RecordedGitScopes {
  readIndex(this: void): Promise<ReturnType<typeof readWorkspaceIndex>>;
  files: WorkerGitRecordFiles;
  readWorkspace(
    this: void,
    scope: CanopyWorkspaceScope,
    signal?: AbortSignal,
  ): Promise<RecordedGitWorkspace>;
  readWorktree(
    this: void,
    record: RecordedGitWorkspace,
    worktreeId: string,
  ): Promise<{ home: string; row: WorkspaceWorktreeReadRow }>;
  readCheckoutPath(
    this: void,
    scope: CanopyWorkspaceScope,
    repoId: string,
  ): Promise<string | null>;
}

/** The records-only part of the worker. Diff admission in main needs no Git hosts. */
function createRecordedGitScopes(options: RecordOptions): RecordedGitScopes {
  const { dataRoot, authorityId, recordsTargetId } = options;
  if (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot)
    throw new Error('Recorded Git hosts require a canonical data root.');
  if (authorityId.trim() === '' || recordsTargetId.trim() === '')
    throw new Error('Recorded Git hosts require an authority and a target.');
  const files: WorkerGitRecordFiles = { ...NODE_FILES, ...options.files };
  /** Validates every selector before the first read; returns the owner selector. */
  function checkSelectors(scope: CanopyWorkspaceScope): string | undefined {
    if (!safeId(scope.workspaceId))
      throw invalid('The workspace id is invalid.');
    if (scope.worktreeId !== undefined && !safeId(scope.worktreeId))
      throw invalid('The worktree id is invalid.');
    if (
      scope.repoId !== undefined &&
      scope.repoId !== WORKSPACE_ROOT_REPO_ID &&
      !safeId(scope.repoId)
    )
      throw invalid('The repository id is invalid.');
    if (scope.organizationId === undefined) return undefined;
    const selector = normalizeUuid(scope.organizationId);
    if (selector === null) throw invalid('The organization id is invalid.');
    return selector;
  }

  async function readIndex(): Promise<ReturnType<typeof readWorkspaceIndex>> {
    return readWorkspaceIndex(
      await files.readRecord(join(dataRoot, 'workspaces', 'index.json')),
      () => undefined,
    );
  }

  /** The one readable index entry for `workspaceId`. */
  async function indexEntry(
    workspaceId: string,
  ): Promise<RecordedGitWorkspace['type']> {
    const index = await readIndex();
    if (index.authority === 'unreadable' || index.authority === 'absent')
      throw unresolved();
    if (
      index.unreadableEntries.some(
        (entry) => typeof entry.id !== 'string' || entry.id === workspaceId,
      )
    )
      throw unresolved();
    const [selected, ...others] = index.entries.filter(
      (entry) => entry.id === workspaceId,
    );
    if (!selected || others.length > 0) throw unresolved();
    return selected.type;
  }

  function recordedRepos(config: Record<string, unknown>): RecordedGitRepo[] {
    if (config.repos !== undefined && !Array.isArray(config.repos))
      throw unresolved();
    const repos: RecordedGitRepo[] = [];
    for (const repo of Array.isArray(config.repos) ? config.repos : []) {
      if (
        !isRecord(repo) ||
        !safeId(repo.id) ||
        typeof repo.name !== 'string' ||
        typeof repo.repoPath !== 'string'
      )
        throw unresolved();
      repos.push({
        id: repo.id,
        name: repo.name,
        repoPath: usablePath(repo.repoPath),
      });
    }
    return repos;
  }

  /** Refuses a manifest for another workspace, authority, target or owner. */
  function checkManifest(
    config: Record<string, unknown>,
    workspaceId: string,
    selector: string | undefined,
  ): void {
    const expected = { workspaceId, authorityId, targetId: recordsTargetId };
    for (const key of ['workspaceId', 'authorityId', 'targetId'] as const)
      if (config[key] !== undefined && config[key] !== expected[key])
        throw unresolved();
    const owner = classifyPersistedWorkspaceOwner(config.owner);
    if (owner.kind === 'malformed') throw unresolved();
    const organizationId =
      owner.kind === 'organization' ? owner.owner.organizationId : undefined;
    if (selector !== undefined && selector !== organizationId)
      throw unresolved();
  }

  /** One tracked workspace's manifest, read with the scope reader's checks. */
  async function readWorkspace(
    scope: CanopyWorkspaceScope,
    /** Ends the read between its index and manifest reads. */
    signal?: AbortSignal,
  ): Promise<RecordedGitWorkspace> {
    const selector = checkSelectors(scope);
    const workspaceId = scope.workspaceId ?? '';
    const type = await indexEntry(workspaceId);
    if (signal?.aborted) throw canopyCancelledError();
    const base = join(dataRoot, 'workspaces', workspaceId);
    const manifest = readWorkspaceManifest(
      await files.readRecord(join(base, 'workspace.json')),
    );
    if (manifest.authority !== 'ok') throw unresolved();
    const config = manifest.document;
    const declared =
      config.type === undefined
        ? typeof config.repoPath === 'string'
          ? 'single-repo'
          : 'multi-repo'
        : config.type;
    if (declared !== type) throw unresolved();
    checkManifest(config, workspaceId, selector);
    return {
      workspaceId,
      type,
      base,
      checkoutsRoot: worktreeCheckoutsRootOf(dataRoot, workspaceId, config),
      repoPath: type === 'single-repo' ? usablePath(config.repoPath) : null,
      sourceRepoPath: usablePath(config.sourceRepoPath),
      repos: recordedRepos(config),
    };
  }

  /** A worktree a tracked code workspace lists: its checkout and its row. */
  async function readWorktree(
    record: RecordedGitWorkspace,
    worktreeId: string,
  ): Promise<{ home: string; row: WorkspaceWorktreeReadRow }> {
    if (record.type === 'cowork') throw unresolved();
    const list = readWorktreeList(
      await files.readRecord(join(record.base, 'worktrees.json')),
      record.workspaceId,
    );
    if (list.authority !== 'ok' || list.unreadableRowIds.includes(worktreeId))
      throw unresolved();
    const rows = list.worktrees.filter((row) => row.uuid === worktreeId);
    const [row] = rows;
    if (
      rows.length !== 1 ||
      !row ||
      (row.workspaceId !== undefined && row.workspaceId !== record.workspaceId)
    )
      throw unresolved();
    // The row read from this record's base names the checkout.
    return {
      home: join(record.checkoutsRoot, worktreeCheckoutNameOfRow(row)),
      row,
    };
  }

  // desktop `resolveDiffRepository`, over the records: the worktree must be
  // listed, and a member is a directory under its `repos/`. The checkout the
  // read-only diff and fact reads share (CAN-6803).
  async function readCheckoutPath(
    scope: CanopyWorkspaceScope,
    repoId: string,
  ): Promise<string | null> {
    if (scope.worktreeId === undefined)
      throw invalid('The worktree id is invalid.');
    const record = await readWorkspace(scope);
    const { home } = await readWorktree(record, scope.worktreeId);
    if (repoId === WORKSPACE_ROOT_REPO_ID) return home;
    if (record.type !== 'multi-repo' || !safeId(repoId)) return null;
    const path = join(home, 'repos', repoId);
    const entry = await files.lstat(path).catch(() => null);
    return entry?.isDirectory() === true ? path : null;
  }

  return { files, readIndex, readWorkspace, readWorktree, readCheckoutPath };
}

export function resolveRecordedDiffCheckout(
  options: RecordOptions,
  scope: CanopyWorkspaceScope,
  repoId: string,
): Promise<string | null> {
  return createRecordedGitScopes(options).readCheckoutPath(scope, repoId);
}

/**
 * `worker.git.*` hosts over canonical workspace records and a read-only Git
 * host: every repository location comes from a tracked record, and a root
 * derived from Git output is used only when the records name it. Reads only:
 * no Canopy store, ref or preference is written, except by a supplied
 * `remoteDefaultEffect` (CAN-9912).
 */
export function createRecordedWorkerGitHosts(
  options: RecordedWorkerGitHostsOptions,
): RecordedWorkerGitHosts {
  const { authorityId, git } = options;
  const { files, readIndex, readWorkspace, readWorktree, readCheckoutPath } =
    createRecordedGitScopes(options);
  const now = options.now ?? ((): Date => new Date());

  /** Every repository location the workspace records. */
  function recordedLocations(record: RecordedGitWorkspace): string[] {
    return [
      record.repoPath,
      record.sourceRepoPath,
      ...record.repos.map(({ repoPath }) => repoPath),
    ].filter((location): location is string => location !== null);
  }

  async function sameLocation(left: string, right: string): Promise<boolean> {
    if (left === right) return true;
    const [realLeft, realRight] = await Promise.all([
      files.realpath(left).catch(() => null),
      files.realpath(right).catch(() => null),
    ]);
    return realLeft !== null && realLeft === realRight;
  }

  /**
   * CAN-9912: the main root Git names for `location`, exactly as the
   * desktop's `getRepoRootFromWorktree` derives a shadow's key.
   */
  async function linkedMainRoot(
    location: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> {
    const commonDir = firstLine(
      await git.read({ kind: 'common-dir' }, location, invocation),
    );
    const resolved = isAbsolute(commonDir)
      ? commonDir
      : join(location, commonDir);
    return dirname(resolved.replace(/[/\\]worktrees[/\\][^/\\]+$/, ''));
  }

  /**
   * The main repository root Git names for `checkout` (desktop's
   * `getRepoRootFromWorktree`), as the recorded location it matches; `null`
   * when no recorded location, or `checkout` itself, is that root.
   */
  async function recordedRoot(
    checkout: string,
    recorded: readonly string[],
    invocation: GitRepositoryReadInvocation,
  ): Promise<string | null> {
    const root = await linkedMainRoot(checkout, invocation);
    for (const candidate of [checkout, ...recorded])
      if (await sameLocation(root, candidate)) return candidate;
    return null;
  }

  /** A configured reference location at its recorded main root, else as configured. */
  async function referenceRoot(
    configured: string,
    record: RecordedGitWorkspace,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> {
    try {
      return (
        (await recordedRoot(
          configured,
          recordedLocations(record),
          invocation,
        )) ?? configured
      );
    } catch {
      invocation.signal.throwIfAborted();
      return configured;
    }
  }

  /**
   * CAN-9221: where a reference add's Git runs. As `referenceRoot`, except
   * that a location whose main root is unrecorded (a linked checkout, say)
   * runs at the main root Git names for it, as the desktop's add does
   * (`getRepoRootFromWorktree`), so an add with no start point branches from
   * the same HEAD. That root is used only when it exists, Git names it as
   * its own work tree's top level, and it keys to the common directory the
   * write is fenced by (the guard holds that key while this runs); otherwise
   * Git runs at the configured location, as before.
   */
  async function addReferenceRoot(
    configured: string,
    record: RecordedGitWorkspace,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> {
    try {
      const recorded = await recordedRoot(
        configured,
        recordedLocations(record),
        invocation,
      );
      if (recorded !== null) return recorded;
      const commonDir = firstLine(
        await git.read({ kind: 'common-dir' }, configured, invocation),
      );
      const resolved = isAbsolute(commonDir)
        ? commonDir
        : join(configured, commonDir);
      const root = await files.realpath(
        dirname(resolved.replace(/[/\\]worktrees[/\\][^/\\]+$/, '')),
      );
      const topLevel = firstLine(
        await git.read({ kind: 'toplevel' }, root, invocation),
      );
      if ((await files.realpath(topLevel)) !== root) return configured;
      const [rootKey, fenceKey] = await Promise.all([
        gitCommonDirKey(root, files),
        gitCommonDirKey(configured, files),
      ]);
      return rootKey === fenceKey ? root : configured;
    } catch {
      invocation.signal.throwIfAborted();
      return configured;
    }
  }

  const read = (
    kind: 'origin-url' | 'remote-names' | 'git-dir',
    cwd: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> => git.read({ kind }, cwd, invocation);

  function defaultBranchFacts(
    path: string,
    invocation: GitRepositoryReadInvocation,
    silent = false,
  ): GitDefaultBranchFacts {
    const { signal } = invocation;
    return {
      // Recorded freshness is the in-process projection's; this host reads
      // no Canopy store.
      readHint: () => Promise.resolve(null),
      readRemoteHead: async () =>
        (
          await git.read(
            { kind: 'remote-head', ...(silent && { silent: true }) },
            path,
            invocation,
          )
        ).match(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m)?.[1] ?? null,
      readLocalOriginHead: async (): Promise<string | null> => {
        try {
          const ref = await git.read({ kind: 'origin-head' }, path, invocation);
          return (
            ref.replace(/\r?\n$/, '').replace('refs/remotes/origin/', '') ||
            null
          );
        } catch {
          signal.throwIfAborted();
          return null;
        }
      },
      readConventional: async (): Promise<string | null> => {
        for (const branch of GIT_CONVENTIONAL_DEFAULT_BRANCHES) {
          try {
            await git.read({ kind: 'origin-branch', branch }, path, invocation);
            return branch;
          } catch {
            signal.throwIfAborted();
          }
        }
        return null;
      },
    };
  }

  /**
   * The checkout a listed worktree, or its member `repoId`, names. `own`
   * keeps develop's `repos/<repoId>` for fetch, pull, merge, commit and push
   * (CAN-8383).
   */
  async function recordedCheckout(
    record: RecordedGitWorkspace,
    scope: CanopyWorkspaceScope,
    memberFolder: 'recorded' | 'own' = 'recorded',
  ): Promise<RecordedGitRepository> {
    const { home, row } = await readWorktree(record, scope.worktreeId ?? '');
    if (scope.repoId === undefined || scope.repoId === WORKSPACE_ROOT_REPO_ID)
      return {
        path: home,
        recorded: [record.repoPath ?? record.sourceRepoPath].filter(
          (location): location is string => location !== null,
        ),
      };
    const member =
      record.type === 'multi-repo'
        ? record.repos.find(({ id }) => id === scope.repoId)
        : undefined;
    if (!member) throw unresolved();
    // Desktop `resolveWorktreeRepoPath` / `resolveWorktreeOwnRepoPath`, in
    // lockstep.
    const dirName =
      memberFolder === 'own'
        ? member.id
        : await presentMemberCheckoutDirName(
            record.repos,
            member.id,
            readRecordedCheckouts(row.creation),
            (name) =>
              files.lstat(join(home, 'repos', name)).then(
                () => true,
                () => false,
              ),
          );
    return {
      path: join(home, 'repos', dirName),
      recorded: member.repoPath === null ? [] : [member.repoPath],
      member: true,
    };
  }

  /**
   * Whether Git finds the same repository from `checkout` as from its real
   * parent folder: a member folder that lost its Git metadata, inside another
   * checkout. The read host runs no `--show-toplevel`, so `--git-dir` stands
   * in. Every member-scoped write's checkout resolution refuses when it does,
   * as does a branch list redirected to another member's folder.
   */
  async function isInsideAnotherCheckout(
    checkout: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<boolean> {
    const gitDirFrom = async (cwd: string): Promise<string | null> => {
      try {
        return resolve(
          cwd,
          firstLine(await git.read({ kind: 'git-dir' }, cwd, invocation)),
        );
      } catch {
        invocation.signal.throwIfAborted();
        // Probe failure falls through: the guard refuses only a proven wrong
        // checkout, never what develop completes. A missing folder fails in Git.
        return null;
      }
    };
    const own = await gitDirFrom(checkout);
    if (own === null) return false;
    // Locations only: any Git root passes, including another repository's
    // (a symlink to its root, say). Checking repository identity is CAN-8525.
    // A symlinked member folder: the folder its target sits in.
    const real = await files.realpath(checkout).catch(() => checkout);
    const enclosing = await gitDirFrom(dirname(real));
    return enclosing !== null && (await sameLocation(own, enclosing));
  }

  /** `worktree list --porcelain` in the recorded main root of `path`. */
  async function readRecordedWorktreeList(
    { path, recorded }: RecordedGitRepository,
    invocation: GitRepositoryReadInvocation,
  ): Promise<{ output: string; checkoutPath: string }> {
    const root = await recordedRoot(path, recorded, invocation);
    if (root === null) throw new GitRepositoryReadError('invalid_request');
    return {
      output: await git.read({ kind: 'worktree-list' }, root, invocation),
      checkoutPath: path,
    };
  }

  const branchList: WorkerGitBranchListHost<RecordedGitRepository> = {
    authorityId,
    resolveRepository: async ({ scope, repository }, context) => {
      const record = await readWorkspace(scope);
      if (repository.kind === 'reference') {
        const configured =
          record.type === 'single-repo'
            ? record.repoPath
            : record.type === 'multi-repo'
              ? record.sourceRepoPath
              : null;
        if (configured === null) return null;
        const path = await referenceRoot(
          configured,
          record,
          invocationOf(context),
        );
        return { path, recorded: [path] };
      }
      const checkout = await recordedCheckout(record, scope);
      // A read redirected to another member's folder is guarded as writes
      // are, so a folder that lost `.git` never lists the enclosing
      // workspace's branches; a failed probe still lists. A member's own
      // folder stays unprobed, as on develop.
      if (
        checkout.member === true &&
        basename(checkout.path) !== scope.repoId &&
        (await isInsideAnotherCheckout(checkout.path, invocationOf(context)))
      )
        throw unresolved();
      return checkout;
    },
    reads: (checkout, context) => {
      const invocation = invocationOf(context);
      return {
        readBranchRefs: () =>
          git.read({ kind: 'branch-refs' }, checkout.path, invocation),
        readWorktreeList: () => readRecordedWorktreeList(checkout, invocation),
        defaultBranchFacts: defaultBranchFacts(
          checkout.path,
          invocation,
          options.os === 'win32',
        ),
        readHeadUnborn: async () =>
          (
            await readGitHeadState(checkout.path, {
              verifyCommit: () =>
                git.read({ kind: 'head-commit' }, checkout.path, invocation),
              signal: invocation.signal,
            })
          ).headUnborn,
      };
    },
    now: () => now().getTime(),
    remoteDefaultEffect: options.remoteDefaultEffect,
  };

  const writes = options.writes ?? UNAVAILABLE_WRITES;

  /**
   * The write host's commands in `cwd`. A write host that is stopping or has
   * no Git interrupts the change instead of answering. After a cancel an
   * effect that has not started does not start: `unlessCancelled` hands the
   * request's signal to the write host, which checks it again just before
   * Git spawns (CAN-10856). Every other write runs without it, so a read or a
   * recovery runs to its end. Every command runs with the request's
   * forwarded environment (CAN-5496).
   */
  function writeCommands(
    cwd: string,
    { signal, environment }: GitRepositoryReadInvocation,
  ): {
    readonly run: (
      write: GitRepositoryWrite,
    ) => Promise<GitRepositoryWriteOutput>;
    readonly succeeded: (write: GitRepositoryWrite) => Promise<string>;
    readonly unlessCancelled: (write: GitRepositoryWrite) => Promise<void>;
    /** `unlessCancelled`, answering Git's output. */
    readonly unlessCancelledOutput: (
      write: GitRepositoryWrite,
    ) => Promise<string>;
    readonly probe: (write: GitRepositoryWrite) => Promise<boolean>;
  } {
    const run = async (
      write: GitRepositoryWrite,
      cancellable = false,
    ): Promise<GitRepositoryWriteOutput> => {
      try {
        return await writes.run(
          write,
          cwd,
          environment,
          cancellable ? signal : undefined,
        );
      } catch (error) {
        // The write host saw the cancel before it spawned Git.
        if (
          error instanceof GitRepositoryWriteError &&
          error.code === 'cancelled'
        )
          throw new GitBranchWriteInterrupted(
            'cancelled',
            CANCELLED_MESSAGE,
            error,
          );
        if (
          error instanceof GitRepositoryWriteError &&
          UNAVAILABLE_WRITE_CODES.has(error.code)
        )
          throw new GitBranchWriteInterrupted(
            'unavailable',
            error.message,
            error,
          );
        throw error;
      }
    };
    const succeeded = async (
      write: GitRepositoryWrite,
      cancellable = false,
    ): Promise<string> => {
      const output = await run(write, cancellable);
      if (output.exitCode !== 0) throw gitWriteExitError(output);
      return output.stdout;
    };
    // The caller was already answered `cancelled`: a fetch or effect that
    // has not started does not start. A started one still runs to its end.
    const unlessCancelledOutput = async (
      write: GitRepositoryWrite,
    ): Promise<string> => {
      if (signal.aborted)
        throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
      return succeeded(write, true);
    };
    return {
      run: (write) => run(write),
      succeeded: (write) => succeeded(write),
      unlessCancelled: async (write) => {
        await unlessCancelledOutput(write);
      },
      unlessCancelledOutput,
      probe: async (write) => {
        try {
          return (await run(write)).exitCode === 0;
        } catch (error) {
          if (
            error instanceof GitRepositoryWriteError &&
            error.code === 'invalid_request'
          )
            return false;
          throw error;
        }
      },
    };
  }

  /**
   * A worktree listing cut short by the dispatcher signal or by the read
   * host interrupts the change; Git's own failure is the caller's to judge.
   */
  async function interruptibleListing<T>(
    signal: AbortSignal,
    list: () => Promise<T>,
  ): Promise<T> {
    try {
      return await list();
    } catch (error) {
      if (signal.aborted)
        throw new GitBranchWriteInterrupted(
          'cancelled',
          CANCELLED_MESSAGE,
          error,
        );
      if (
        error instanceof GitRepositoryReadError &&
        BEST_EFFORT_READ_CODES.has(error.code)
      )
        throw error;
      throw new GitBranchWriteInterrupted(
        'unavailable',
        error instanceof GitRepositoryReadError
          ? error.message
          : 'The Git host is unavailable.',
        error,
      );
    }
  }

  /**
   * The branch write port over the write host. A probe answers `false` only
   * when Git ran and said no (or the host refused the value, which no ref can
   * match), as the desktop's did; reads and effects reject. A worktree
   * listing Git fails reads as no occupied branch.
   */
  function branchWritePort(
    checkout: RecordedGitRepository,
    invocation: GitRepositoryReadInvocation,
  ): GitBranchWritePort {
    const { run, succeeded, unlessCancelled, probe } = writeCommands(
      checkout.path,
      invocation,
    );
    const readHeadRef = async (): Promise<string | null> => {
      const { exitCode, stdout } = await run({ kind: 'symbolic-head' });
      if (exitCode === 1) return null;
      if (exitCode !== 0) throw new GitRepositoryWriteError('exit_status');
      return stdout.replace(/\r?\n$/, '');
    };
    return {
      signal: invocation.signal,
      hasUncommittedChanges: async () =>
        firstLine(await succeeded({ kind: 'status' })).length > 0,
      readWorktreeList: () =>
        interruptibleListing(invocation.signal, () =>
          readRecordedWorktreeList(checkout, invocation),
        ),
      localBranchExists: (branch) => probe({ kind: 'local-branch', branch }),
      remoteBranchExists: (branch) => probe({ kind: 'remote-branch', branch }),
      fetchRemoteBranch: (branch) =>
        unlessCancelled({ kind: 'fetch-origin-branch', branch }),
      isValidBranchName: (name) => probe({ kind: 'check-branch-name', name }),
      listLocalBranchesUnder: async (name) =>
        firstLine(await succeeded({ kind: 'local-branches-under', name })),
      currentBranch: async () => {
        const ref = await readHeadRef();
        return ref?.startsWith('refs/heads/')
          ? ref.slice('refs/heads/'.length)
          : 'HEAD';
      },
      readHeadRef,
      checkout: async (branch, continuingCreation) => {
        const write = { kind: 'checkout', branch } as const;
        if (continuingCreation) await succeeded(write);
        else await unlessCancelled(write);
      },
      resolveCatalogBranch: async (branch, remote) => {
        const { exitCode, stdout } = await run({
          kind: 'catalog-branch-tip',
          branch,
          remote,
        });
        if (exitCode === 0) return firstLine(stdout);
        if (exitCode !== 128) throw new GitRepositoryWriteError('exit_status');
        return undefined;
      },
      readTrackingConfig: async () => {
        const { exitCode, stdout } = await run({
          kind: 'branch-tracking-config',
        });
        if (exitCode === 1) return '';
        if (exitCode !== 0) throw new GitRepositoryWriteError('exit_status');
        return stdout;
      },
      checkoutNewBranch: (name, startPoint) =>
        unlessCancelled({ kind: 'checkout-new-branch', name, startPoint }),
      createBranch: async (name, startPoint) => {
        await succeeded({ kind: 'prepare-new-branch', name, startPoint });
      },
      renameCurrentBranch: (name) =>
        unlessCancelled({ kind: 'rename-current-branch', name }),
    };
  }

  /**
   * The branch delete port over the write host, in a recorded repository.
   * The worktree listing runs through the read host; any Git failure of it
   * rejects, as the desktop's did.
   */
  function branchDeletePort(
    { path: repository, record }: RecordedBranchRepository,
    invocation: GitRepositoryReadInvocation,
  ): GitBranchDeletePort {
    const { run, succeeded, unlessCancelled, unlessCancelledOutput } =
      writeCommands(repository, invocation);
    return {
      listCheckedOutBranches: () =>
        interruptibleListing(invocation.signal, async () =>
          parseGitCheckedOutBranches(
            await git.read({ kind: 'worktree-list' }, repository, invocation),
          ),
        ),
      // CAN-4731: the default branch, from local origin/HEAD only (every
      // conventional name when Git reports none), and each recorded
      // worktree's base branch. An unreadable list or origin/HEAD fails
      // closed: only Git's own answer that the ref is absent counts as none.
      protectedBranches: async () => {
        const list = readWorktreeList(
          await files.readRecord(join(record.base, 'worktrees.json')),
          record.workspaceId,
        );
        if (
          list.authority !== 'ok' ||
          !list.complete ||
          list.unreadableRowIds.length > 0
        )
          throw unresolved();
        const branches = new Set<string>();
        for (const row of list.worktrees) {
          // A single-repo base, then each multi-repo or workspace-root base
          // by repository; every one is protected, whichever repository the
          // delete names, so none is ever missed.
          const perRepo: unknown = row.trackedRepoBaseBranches;
          const repoBases: unknown[] =
            typeof perRepo === 'object' && perRepo !== null
              ? Object.values(perRepo)
              : [];
          for (const base of [row.trackedBaseBranch, ...repoBases])
            if (typeof base === 'string' && base !== '') branches.add(base);
        }
        let originHead: string | null;
        try {
          originHead = await git.read(
            { kind: 'origin-head' },
            repository,
            invocation,
          );
        } catch (error) {
          invocation.signal.throwIfAborted();
          // `symbolic-ref` exits 128 when origin/HEAD is absent or not
          // symbolic; a signal or any other code is not that answer.
          if (
            !(error instanceof GitRepositoryReadError) ||
            error.code !== 'exit_status' ||
            error.exitCode !== 128
          )
            throw unresolved();
          originHead = null;
        }
        const defaultBranch = (originHead ?? '')
          .replace(/\r?\n$/, '')
          .replace('refs/remotes/origin/', '');
        if (defaultBranch !== '') branches.add(defaultBranch);
        else
          for (const branch of GIT_CONVENTIONAL_DEFAULT_BRANCHES)
            branches.add(branch);
        return branches;
      },
      deleteBranch: (branch, force) =>
        unlessCancelled({
          kind: force ? 'force-delete-branch' : 'delete-branch',
          branch,
        }),
      deleteBranchRef: (branch, tip) =>
        unlessCancelled({ kind: 'delete-branch-ref', branch, tip }),
      // CAN-10710: the branch's tip for a `forceAtTip` delete, read just
      // before its `branch -D`.
      branchTip: async (branch) => {
        const { exitCode, stdout } = await run({
          kind: 'catalog-branch-tip',
          branch,
          remote: false,
        });
        if (exitCode === 0) return firstLine(stdout);
        if (exitCode !== 128) throw new GitRepositoryWriteError('exit_status');
        return undefined;
      },
      // CAN-10710: the delete as an effect that a cancel stops only before
      // it starts, up to Git's spawn (CAN-10856); the recreate always runs
      // once its delete has.
      forceDeleteBranchReporting: async (branch, hashLength) => {
        if (hashLength !== 40 && hashLength !== 64)
          throw new GitRepositoryWriteError('invalid_request');
        return unlessCancelledOutput({
          kind: 'force-delete-branch-reporting',
          branch,
          hashLength,
        });
      },
      createBranchAt: async (branch, commit) => {
        await succeeded({ kind: 'create-branch-at', branch, commit });
      },
    };
  }

  /**
   * The repository a workspace record names for `repoId`: its own repository
   * (single-repo, or a multi-repo source repository) for an absent id or
   * `__workspace_root__`, else that multi-repo member's.
   */
  function recordedRepositoryLocation(
    record: RecordedGitWorkspace,
    repoId: string | undefined,
  ): string | null {
    if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID)
      return record.type === 'single-repo'
        ? record.repoPath
        : record.type === 'multi-repo'
          ? record.sourceRepoPath
          : null;
    if (record.type !== 'multi-repo') return null;
    return record.repos.find(({ id }) => id === repoId)?.repoPath ?? null;
  }

  function recordedRepository(
    record: RecordedGitWorkspace,
    scope: WorkerGitRecordedRepositoryScope,
  ): string {
    const location = recordedRepositoryLocation(record, scope.repoId);
    if (location === null) throw unresolved();
    return location;
  }

  /** A member-scoped write refuses a folder Git resolves to another checkout. */
  async function writeCheckout(
    scope: CanopyWorkspaceScope,
    context: CanopyHandlerContext,
    memberFolder: 'recorded' | 'own',
  ): Promise<RecordedGitRepository> {
    const checkout = await recordedCheckout(
      await readWorkspace(scope),
      scope,
      memberFolder,
    );
    if (
      checkout.member === true &&
      (await isInsideAnotherCheckout(checkout.path, invocationOf(context)))
    )
      throw unresolved();
    return checkout;
  }

  const branchWrite: WorkerGitBranchWriteHost<
    RecordedGitRepository,
    RecordedBranchRepository
  > = {
    authorityId,
    resolveCheckout: (scope, context) =>
      writeCheckout(scope, context, 'recorded'),
    port: (checkout, context) =>
      branchWritePort(checkout, invocationOf(context)),
    resolveRepository: async (scope) => {
      const record = await readWorkspace(scope);
      return { path: recordedRepository(record, scope), record };
    },
    deletePort: (repository, context) =>
      branchDeletePort(repository, invocationOf(context)),
  };

  /**
   * An add's fetch of `origin`: a failure leaves the add on the refs it has,
   * except that a sign-in the user was asked for and that failed (or was
   * declined) fails it with its typed `authFailed` details, instead of
   * adding from a stale base (CAN-9905).
   */
  async function fetchOriginForAdd(
    commands: ReturnType<typeof writeCommands>,
    invocation: GitRepositoryReadInvocation,
  ): Promise<void> {
    try {
      await commands.succeeded({ kind: 'fetch-origin', prune: false });
    } catch (error) {
      if (error instanceof GitBranchWriteInterrupted) throw error;
      if (
        requestsGitCredentialSignIn(invocation.environment) &&
        error instanceof GitRepositoryWriteError &&
        error.details?.gitFailure === 'authFailed'
      )
        throw gitWriteOperationError(error);
    }
  }

  /**
   * Whether Git lists `path` among `repository`'s worktrees, comparing real
   * locations (as given when one does not resolve). A listing Git fails
   * throws.
   */
  async function isRegisteredWorktree(
    repository: string,
    path: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<boolean> {
    const listed = parseGitWorktreeListPorcelain(
      await git.read({ kind: 'worktree-list' }, repository, invocation),
    );
    const real = await files.realpath(path).catch(() => path);
    for (const entry of listed)
      if (
        (await files
          .realpath(entry.worktreePath)
          .catch(() => entry.worktreePath)) === real
      )
        return true;
    return false;
  }

  /** The repository an add for `scope` runs in, from its records (CAN-9221). */
  async function addRepository(
    scope: WorkerGitWorktreeScope,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> {
    const record = await readWorkspace(scope);
    const member =
      scope.repoId !== undefined && scope.repoId !== WORKSPACE_ROOT_REPO_ID;
    return (member ? referenceRoot : addReferenceRoot)(
      recordedRepository(record, scope),
      record,
      invocation,
    );
  }

  /**
   * CAN-10303: whether `path` is a registered worktree of the repository an
   * add for `scope` runs in. Worktree repair reads it for a folder it finds.
   */
  async function checkoutRegistered(
    scope: WorkerGitWorktreeScope,
    path: string,
    context: CanopyHandlerContext,
  ): Promise<boolean> {
    const invocation = invocationOf(context);
    return isRegisteredWorktree(
      await addRepository(scope, invocation),
      path,
      invocation,
    );
  }

  /**
   * CAN-10303: whether `branch` is a local branch or one on `origin` in the
   * repository an add for `scope` runs in, after fetching that branch from
   * `origin`. Worktree repair reads it to choose the add's mode. The fetch is
   * the write host's bounded single-branch one, since repair holds the
   * repository's chain across it; a failure leaves the probe on the refs it
   * has, and the add's own fetch keeps its sign-in rule (CAN-9905).
   */
  /**
   * CAN-10906: whether `repository` has no `origin` remote, from its remote
   * names. An origin whose URL can't be read is still an origin, and names
   * that can't be read answer false, so a failed fetch is never taken as a
   * repository with nothing to refresh.
   */
  async function hasNoOrigin(
    repository: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<boolean> {
    try {
      const names = await read('remote-names', repository, invocation);
      return !names.split('\n').some((name) => name.trim() === 'origin');
    } catch {
      invocation.signal.throwIfAborted();
      return false;
    }
  }

  async function addBranchFacts(
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
  ): Promise<{
    readonly local: boolean;
    readonly remote: boolean;
    readonly originRefreshed: boolean;
  }> {
    const invocation = {
      ...invocationOf(context),
      signal: new AbortController().signal,
    };
    const repository = await addRepository(scope, invocation);
    const commands = writeCommands(repository, invocation);
    // As main's repair (`fetchOrigin`, whose failure it awaits away):
    // `git fetch origin` within the configured refspec, and a fetch that
    // fails or stops at the bound leaves the probe on the refs it has. Only
    // a stopped or cancelled Git host is answered. CAN-10906: the answer says
    // whether origin was refreshed; with no origin, nothing needed it.
    let originRefreshed = true;
    try {
      await commands.succeeded({ kind: 'fetch-origin-bounded' });
    } catch (error) {
      if (error instanceof GitBranchWriteInterrupted) throw error;
      originRefreshed = await hasNoOrigin(repository, invocation);
    }
    const [local, remote] = await Promise.all([
      commands.probe({ kind: 'local-branch', branch }),
      commands.probe({ kind: 'remote-branch', branch }),
    ]);
    return { local, remote, originRefreshed };
  }

  async function isBranchNameAvailable(
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
  ): Promise<boolean> {
    const invocation = invocationOf(context);
    const { succeeded, probe } = writeCommands(
      await addRepository(scope, invocation),
      invocation,
    );
    // CAN-7169: never hand Git an option-shaped name, even to validate it.
    if (
      branch.startsWith('-') ||
      !(await probe({ kind: 'check-branch-name', name: branch }))
    )
      return false;
    return isGitBranchNameFree(
      {
        localBranchExists: (name) =>
          probe({ kind: 'local-branch', branch: name }),
        listLocalBranchesUnder: (name) =>
          succeeded({ kind: 'local-branches-under', name }),
      },
      branch,
    );
  }

  async function isValidBranchName(
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
  ): Promise<boolean> {
    const invocation = invocationOf(context);
    const { probe } = writeCommands(
      await addRepository(scope, invocation),
      invocation,
    );
    // CAN-7169: never hand Git an option-shaped name, even to validate it.
    return (
      !branch.startsWith('-') &&
      probe({ kind: 'check-branch-name', name: branch })
    );
  }

  async function existingBranchFacts(
    scope: WorkerGitWorktreeScope,
    branch: string,
    context: CanopyHandlerContext,
    options?: { readonly fetch?: boolean },
  ): Promise<RecordedExistingBranchFacts> {
    const invocation = invocationOf(context);
    const repository = await addRepository(scope, invocation);
    const { succeeded, probe } = writeCommands(repository, invocation);
    let originRefreshed = options?.fetch !== false;
    // CAN-10863: the admission's fetch runs no askpass helper, as main's.
    if (originRefreshed)
      try {
        await succeeded({ kind: 'fetch-origin-bounded', askpass: 'off' });
      } catch (error) {
        if (error instanceof GitBranchWriteInterrupted) throw error;
        originRefreshed = false;
      }
    // As the desktop's settleAll (heron E6): every probe ends before the
    // answer, so no Git process outlives a refusal that frees the key.
    const [localRead, remoteRead, listRead] = await Promise.allSettled([
      probe({ kind: 'local-branch', branch }),
      probe({ kind: 'remote-branch', branch }),
      git.read({ kind: 'worktree-list' }, repository, invocation),
    ]);
    if (localRead.status === 'rejected') throw localRead.reason;
    if (remoteRead.status === 'rejected') throw remoteRead.reason;
    if (listRead.status === 'rejected') throw listRead.reason;
    const local = localRead.value;
    const remote = remoteRead.value;
    const listed = listRead.value;
    const checkedOutAt = parseGitWorktreeListPorcelain(listed).find(
      (entry) => entry.branchName === branch,
    )?.worktreePath;
    return {
      local,
      remote,
      originRefreshed,
      ...(checkedOutAt === undefined ? {} : { checkedOutAt }),
    };
  }

  async function resolveBase(
    scope: WorkerGitWorktreeScope,
    baseBranch: string,
    context: CanopyHandlerContext,
  ): Promise<RecordedCreateBase | 'origin-missing' | 'unsupported'> {
    // shortcut: a commit ID, a refs/ name or a tag resolve in process (C1a.2), until the hosts can read and peel a commit.
    // CAN-10925: so does an explicit local:/remote: base, before any probe or
    // fetch: it's no branch name, so neither could serve it.
    if (
      /^[a-fA-F0-9]{40}$/.test(baseBranch) ||
      baseBranch.startsWith('refs/') ||
      isExplicitWorktreeBaseBranch(baseBranch)
    )
      return 'unsupported';
    const invocation = invocationOf(context);
    const repository = await addRepository(scope, invocation);
    const { succeeded, probe } = writeCommands(repository, invocation);
    // As the desktop's `fetchOrigin`: a failed fetch leaves the refs it has
    // (heron E1). Only an interrupted call stops the create.
    const fetchOrigin = async (askpass?: 'off'): Promise<void> => {
      try {
        await succeeded({
          kind: 'fetch-origin-bounded',
          ...(askpass && { askpass }),
        });
      } catch (error) {
        if (error instanceof GitBranchWriteInterrupted) throw error;
      }
    };
    if (baseBranch.startsWith('origin/')) {
      const trackedBranch = baseBranch.slice('origin/'.length);
      // CAN-10904: an origin base's fetch runs no askpass helper, as main's:
      // a failure leaves the ref as it is, or answers `origin-missing`.
      await fetchOrigin('off');
      if (!(await probe({ kind: 'remote-branch', branch: trackedBranch })))
        return 'origin-missing';
      return {
        trackedBranch,
        startPoint: `refs/remotes/origin/${trackedBranch}`,
      };
    }
    if (await probe({ kind: 'local-branch', branch: baseBranch }))
      return {
        trackedBranch: baseBranch,
        startPoint: `refs/heads/${baseBranch}`,
      };
    // A bare name keeps the askpass helpers, as main's: after a failed fetch
    // the in-process resolution falls through to a same-named tag or commit
    // (CAN-10904).
    await fetchOrigin();
    if (await probe({ kind: 'remote-branch', branch: baseBranch }))
      return {
        trackedBranch: baseBranch,
        startPoint: `refs/remotes/origin/${baseBranch}`,
      };
    return 'unsupported';
  }

  const worktreeWrite: WorkerGitWorktreeWriteHost = {
    authorityId,
    // CAN-9221: worktree create's revision 2 modes.
    servesAddRevision: true,
    resolve: async (scope, context, operation) => {
      const record = await readWorkspace(scope);
      const cleanup = context.execution?.gitCleanup;
      let removalHome: string | undefined;
      if (
        cleanup &&
        (operation === 'add' ||
          !isAbsolute(cleanup.repository) ||
          (scope.repoId !== undefined &&
            scope.repoId !== WORKSPACE_ROOT_REPO_ID &&
            !isValidId(scope.repoId)))
      )
        throw unresolved();
      if (operation === 'remove' && scope.worktreeId !== undefined) {
        const name = cleanup?.expectedCheckoutName;
        if (cleanup && !isValidId(name)) throw unresolved();
        // Rollback may precede the list append. Never infer absence from a
        // corrupt list, or take another row's checkout by its display name.
        if (cleanup?.rollbackCreated && name && record.type !== 'cowork') {
          const list = readWorktreeList(
            await files.readRecord(join(record.base, 'worktrees.json')),
            record.workspaceId,
          );
          if (
            list.authority === 'absent' ||
            (list.authority === 'ok' &&
              list.complete &&
              !list.worktrees.some(
                (row) =>
                  row.uuid === scope.worktreeId ||
                  worktreeCheckoutNameOfRow(row) === name,
              ))
          )
            removalHome = join(record.checkoutsRoot, name);
        }
        if (!removalHome) {
          const removed = await readWorktree(record, scope.worktreeId);
          if (cleanup && worktreeCheckoutNameOfRow(removed.row) !== name)
            throw unresolved();
          removalHome = removed.home;
        }
      }
      // CAN-9221: an add's checkout is named by its recorded (reserved) row,
      // never by the bare worktree id; with no row it is refused before Git.
      const added =
        operation === 'add' && scope.worktreeId !== undefined
          ? await readWorktree(record, scope.worktreeId)
          : undefined;
      const addHome = added?.home;
      // The admitted source change may have removed the repository binding
      // already. Only the repository comes from the peer, never a target path.
      const configured =
        cleanup?.repository ?? recordedRepository(record, scope);
      const invocation = invocationOf(context);
      // Mutations (including their prerequisite reads) finish once admitted.
      const mutationInvocation = {
        ...invocation,
        signal: new AbortController().signal,
      };
      // CAN-9221: a reference add runs where the desktop's does.
      const member =
        scope.repoId !== undefined && scope.repoId !== WORKSPACE_ROOT_REPO_ID;
      const repository =
        cleanup?.repository ??
        (await (
          operation === 'add' && !member ? addReferenceRoot : referenceRoot
        )(configured, record, mutationInvocation));
      const commands = writeCommands(repository, mutationInvocation);
      const target =
        scope.worktreeId === undefined
          ? undefined
          : join(
              removalHome ??
                join(
                  record.checkoutsRoot,
                  worktreeCheckoutName(record.workspaceId, scope.worktreeId),
                ),
              ...(scope.repoId !== undefined &&
              scope.repoId !== WORKSPACE_ROOT_REPO_ID
                ? ['repos', scope.repoId]
                : []),
            );
      // CAN-9221: an add's checkout lies under its recorded row's folder.
      const addTarget =
        addHome === undefined
          ? undefined
          : join(
              addHome,
              ...(scope.repoId !== undefined &&
              scope.repoId !== WORKSPACE_ROOT_REPO_ID
                ? ['repos', scope.repoId]
                : []),
            );
      const requireTarget = (): string => {
        if (!target) throw unresolved();
        return target;
      };
      const requireAddTarget = (): string => {
        if (!addTarget) throw unresolved();
        return addTarget;
      };
      const fetch = (): Promise<void> =>
        fetchOriginForAdd(commands, mutationInvocation);
      const localBranchExists = (branch: string): Promise<boolean> =>
        commands.probe({ kind: 'local-branch', branch });
      const availableBranchName = (name: string): Promise<string> =>
        selectAvailableGitBranchName(
          branchWritePort(
            { path: repository, recorded: [repository] },
            mutationInvocation,
          ),
          name,
        );
      const worktreeAdd = async (
        branch: string,
        startPoint: string | null,
        create: boolean,
        options: {
          readonly track?: boolean;
          readonly noGuessRemote?: boolean;
        } = {},
      ): Promise<void> => {
        await commands.succeeded({
          kind: 'worktree-add',
          path: requireAddTarget(),
          branch,
          startPoint,
          create,
          ...options,
        });
      };
      const refTip = async (ref: string): Promise<string | undefined> => {
        const branch = catalogBranchOf(ref);
        if (branch === null) throw invalid('The tracking ref is not a branch.');
        const { exitCode, stdout } = await commands.run({
          kind: 'catalog-branch-tip',
          ...branch,
        });
        if (exitCode === 0) return firstLine(stdout);
        if (exitCode !== 128) throw new GitRepositoryWriteError('exit_status');
        return undefined;
      };
      // CAN-10710: the commit a `-b` add makes its branch at, read before the
      // add: the repository's HEAD, a branch's tip, or a pinned commit. No
      // start point and a literal `HEAD` (CAN-10851) both read HEAD, as the
      // desktop's add does, in the folder the add runs in. A short name, as
      // a multi-repo create from a base worktree sends its start point, reads
      // as the local branch `refs/heads/<name>`; if the add resolved it to
      // another ref (a tag of that name), the commits differ and the cancel
      // keeps the branch. A start point read no other way is unknown, and
      // the cancel keeps the branch.
      const startCommit = async (
        startPoint: string | null,
      ): Promise<string | undefined> => {
        const pinned = (startPoint ?? 'HEAD').replace(/\^\{commit\}$/, '');
        if (startPoint === null || pinned === 'HEAD') {
          const { exitCode, stdout } = await commands.run({ kind: 'head-sha' });
          return exitCode === 0 ? firstLine(stdout) : undefined;
        }
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pinned)) return pinned;
        if (catalogBranchOf(startPoint) !== null) return refTip(startPoint);
        return startPoint.startsWith('refs/')
          ? undefined
          : refTip(`refs/heads/${startPoint}`);
      };
      return {
        ...(added !== undefined && {
          checkoutName: worktreeCheckoutNameOfRow(added.row),
        }),
        add: (branch, _backgroundPriority, mode) => {
          if (mode === undefined)
            return addGitWorktree(
              {
                fetch,
                defaultBranch: async () =>
                  (
                    await selectGitDefaultBranch(
                      defaultBranchFacts(repository, mutationInvocation),
                      { now: now().getTime() },
                    )
                  ).defaultBranch,
                localBranchExists,
                availableBranchName,
                startCommit,
                add: (name, startPoint, create) =>
                  worktreeAdd(name, startPoint, create),
              },
              branch,
            );
          if (
            mode.kind === 'startPoint' &&
            mode.trackingRef !== undefined &&
            catalogBranchOf(mode.trackingRef) === null
          )
            throw invalid('The tracking ref is not a branch.');
          return addGitWorktreeWithMode(
            {
              fetch,
              localBranchExists,
              remoteBranchExists: (name) =>
                commands.probe({ kind: 'remote-branch', branch: name }),
              availableBranchName,
              refTip,
              startCommit,
              readTargetHeadRef: async () => {
                const { exitCode, stdout } = await writeCommands(
                  requireAddTarget(),
                  mutationInvocation,
                ).run({ kind: 'symbolic-head' });
                if (exitCode === 1) return null;
                if (exitCode !== 0)
                  throw new GitRepositoryWriteError('exit_status');
                return stdout.replace(/\r?\n$/, '');
              },
              readTrackingConfig: async () => {
                const { exitCode, stdout } = await commands.run({
                  kind: 'branch-tracking-config',
                });
                if (exitCode === 1) return '';
                if (exitCode !== 0)
                  throw new GitRepositoryWriteError('exit_status');
                return stdout;
              },
              targetExists: async () => {
                const path = requireAddTarget();
                if (
                  !(await isRegisteredWorktree(
                    repository,
                    path,
                    mutationInvocation,
                  ))
                )
                  return false;
                try {
                  await files.stat(join(path, '.git'));
                  return true;
                } catch (error) {
                  if (
                    typeof error === 'object' &&
                    error !== null &&
                    Reflect.get(error, 'code') === 'ENOENT'
                  )
                    return false;
                  throw error;
                }
              },
              add: worktreeAdd,
              removeTarget: async () => {
                await commands.succeeded({
                  kind: 'worktree-remove',
                  path: requireAddTarget(),
                });
              },
            },
            branch,
            mode,
          );
        },
        remove: async () => {
          if (cleanup && options.worktreeRemoval) {
            const checkoutPath = requireTarget();
            if (
              !(await lstat(checkoutPath)).isDirectory() ||
              !(await lstat(join(checkoutPath, '.git'))).isFile() ||
              (await realpath(checkoutPath)) !== resolve(checkoutPath) ||
              (await gitCommonDirKey(checkoutPath, files)) !==
                (await gitCommonDirKey(repository, files))
            )
              throw unresolved();
            let pruneRequired = false;
            await options.worktreeRemoval.removeWorktreeCheckout({
              repoPath: repository,
              checkoutPath,
              fallbackRemoveOnFailure: true,
              runWorktreeRemove: async (repo, path, signal) => {
                try {
                  const result = await writes.run(
                    { kind: 'worktree-remove', path },
                    repo,
                    mutationInvocation.environment,
                    signal,
                  );
                  pruneRequired = result.exitCode !== 0;
                  return result;
                } catch (error) {
                  pruneRequired = true;
                  throw error;
                }
              },
            });
            // The folder is gone but the registration may remain. The source
            // command owns its detached prune and warning context.
            if (pruneRequired)
              throw new CanopyOperationError({
                kind: 'internal',
                message: 'Git could not unregister the removed checkout.',
                details: { checkoutRemoved: true },
                retry: { kind: 'never' },
              });
            return;
          }
          await commands.succeeded({
            kind: 'worktree-remove',
            path: requireTarget(),
          });
        },
        prune: async () => {
          await commands.succeeded({ kind: 'worktree-prune' });
        },
      };
    },
  };

  const remote: WorkerGitRemoteHost<string> = {
    authorityId,
    resolveRepository: async ({ scope, repository }, context) => {
      const record = await readWorkspace(scope);
      if (repository.kind === 'source')
        return record.sourceRepoPath === null
          ? null
          : referenceRoot(record.sourceRepoPath, record, invocationOf(context));
      return recordedRepositoryLocation(record, scope.repoId);
    },
    reads: (path, context) => {
      const invocation = invocationOf(context);
      return {
        // desktop `getRemoteUrlStrict`: an absent origin is null, any other
        // failure rejects.
        readOriginUrl: async (): Promise<string | null> => {
          try {
            return firstLine(await read('origin-url', path, invocation));
          } catch (error) {
            invocation.signal.throwIfAborted();
            const remotes = (await read('remote-names', path, invocation))
              .split('\n')
              .map((name) => name.trim());
            if (!remotes.includes('origin')) return null;
            throw error;
          }
        },
        isRepository: () =>
          read('git-dir', path, invocation).then(
            () => true,
            () => false,
          ),
      };
    },
  };

  function healthSources(
    { record, worktreeId, worktreePath }: RecordedGitWorktree,
    invocation: GitRepositoryReadInvocation,
  ): WorktreeHealthSources {
    const isRepository = (path: string): Promise<boolean> =>
      read('git-dir', path, invocation).then(
        () => true,
        () => false,
      );
    return {
      worktreePath,
      readWorkspace: () =>
        Promise.resolve({
          type: record.type,
          repos: record.repos.map(({ id, name, repoPath }) => ({
            id,
            name,
            repoPath,
          })),
          hasSourceRepository: record.sourceRepoPath !== null,
        }),
      // desktop `listWorkspaceWorktreeRepoEntries`.
      listRepositoryEntries: async (): Promise<WorktreeHealthRepoEntry[]> => {
        const entries: WorktreeHealthRepoEntry[] = [];
        if (
          record.type === 'multi-repo' &&
          (record.sourceRepoPath !== null || (await isRepository(worktreePath)))
        )
          entries.push({
            repoId: WORKSPACE_ROOT_REPO_ID,
            repoName: WORKSPACE_ROOT_REPO_NAME,
            repoPath: worktreePath,
          });
        // A call that ended during the root probe lists nothing more.
        if (invocation.signal.aborted) throw canopyCancelledError();
        const names = new Map(record.repos.map(({ id, name }) => [id, name]));
        const reposDir = join(worktreePath, 'repos');
        for (const entry of await files
          .readDirectory(reposDir)
          .catch((error: unknown) => {
            // Only a missing `repos/` lists nothing; unreadable is reported
            // by the health check, not as missing repositories.
            if (isUnreadablePathError(error)) throw error;
            return [];
          })) {
          if (!entry.isDirectory()) continue;
          entries.push({
            repoId: entry.name,
            repoName: names.get(entry.name) ?? entry.name,
            repoPath: join(reposDir, entry.name),
          });
        }
        return entries;
      },
      readWorktreeRow: async (): Promise<WorktreeHealthRow | undefined> => {
        const list = readWorktreeList(
          await files.readRecord(join(record.base, 'worktrees.json')),
          record.workspaceId,
        );
        if (list.authority !== 'ok') return undefined;
        const row = list.worktrees.find(({ uuid }) => uuid === worktreeId);
        return row
          ? { includedRepoIds: row.includedRepoIds, creation: row.creation }
          : undefined;
      },
      stat: (path) => files.stat(path),
      lstat: (path) => files.lstat(path),
      readText: (path) => files.readText(path),
      confirmWorkTree: (path) =>
        git.read({ kind: 'inside-work-tree' }, path, invocation),
      now,
    };
  }

  const worktreeHealth: WorkerGitWorktreeHealthHost<RecordedGitWorktree> = {
    authorityId,
    resolveWorktree: async ({ scope }, context) => {
      const record = await readWorkspace(scope, context.signal);
      if (record.type === 'cowork') throw unresolved();
      // The check reports a missing worktree; it needs no list row.
      return {
        record,
        worktreeId: scope.worktreeId,
        worktreePath: join(
          record.checkoutsRoot,
          worktreeCheckoutName(record.workspaceId, scope.worktreeId),
        ),
      };
    },
    sources: (worktree, context) =>
      healthSources(worktree, invocationOf(context)),
  };

  const mode = getGitExecutableDetectionMode(options.os, options.arch);
  /**
   * The status message for an issue (CAN-9905): the daemon keeps no
   * per-candidate failure text. The Linux not-found text is the desktop's own.
   */
  function describeIssue(issue: WorkerGitExecutableIssue): string {
    switch (issue) {
      case 'selected-unusable':
        return 'Selected Git executable cannot be used. Choose another Git executable or fix this one, then recheck.';
      case 'candidate-unusable':
        return 'Git was found but cannot be used. Fix or reinstall Git, then recheck.';
      case 'not-found':
        return mode === 'linux'
          ? `Git was not found on the login PATH or at ${LINUX_SYSTEM_GIT_PATH}. Install Git with your package manager, then recheck.`
          : 'Git was not found. Install Git, then recheck.';
    }
  }
  function sourceOf(
    facts: Extract<GitExecutableSelectionFacts, { ready: true }>,
  ): WorkerGitExecutableSource {
    switch (facts.origin) {
      case 'saved':
        return mode === 'linux' ? 'user-selected' : 'cache';
      case 'override':
        return mode === 'linux' ? 'user-selected' : 'auto-detected';
      case 'discovery-cache':
        return 'cache';
      case 'login-path':
        return 'login-path';
      case 'system':
        return 'system';
      case 'discovered':
        return 'auto-detected';
      case 'unvalidated':
        return facts.override ? 'cache' : 'not-found';
    }
  }

  function issueOf(
    facts: Extract<GitExecutableSelectionFacts, { ready: false }>,
  ): WorkerGitExecutableIssue {
    if (facts.explicit) return 'selected-unusable';
    return facts.code === 'selection_rejected'
      ? 'candidate-unusable'
      : 'not-found';
  }

  const executable: WorkerGitExecutableHost = {
    authorityId,
    detect: async ({ recheck }, { signal }) => {
      const facts = await git.selectExecutable({ recheck, signal });
      const requirement = getGitExecutableRequirement(options.os, options.arch);
      const status = {
        ...requirement,
        wingetAvailable:
          options.os === 'win32' && (facts.wingetAvailable ?? false),
        checkedAt: now().toISOString(),
      };
      if (facts.ready) {
        const observation: WorkerGitExecutableObservation = {
          status: {
            ...status,
            ready: true,
            version: facts.version,
            source: sourceOf(facts),
            path: facts.path ?? null,
          },
          issue: null,
        };
        return observation;
      }
      if (
        facts.code !== 'git_unavailable' &&
        facts.code !== 'selection_rejected'
      )
        throw new GitRepositoryReadError(facts.code);
      const issue = issueOf(facts);
      return {
        status: {
          ...status,
          ready: false,
          version: null,
          source: 'not-found',
          path: null,
          error: describeIssue(issue),
        },
        issue,
      };
    },
  };

  const diff: WorkerGitDiffHost<string> = {
    authorityId,
    resolveRepository: ({ scope, repoId }) => readCheckoutPath(scope, repoId),
    // Git runs with the request's forwarded environment (CAN-4729); the
    // untracked-size estimate reads the filesystem, not Git.
    reads: (path, context) => {
      const invocation = invocationOf(context);
      return {
        read: (read) => git.read(read, path, invocation),
        estimateUntracked: (paths) =>
          estimateGitUntrackedChanges(path, paths, { confined: true }),
      };
    },
  };

  // Merge, fetch, pull, commit and push keep develop's `repos/<repoId>`, as
  // the desktop's `resolveSyncWriteCheckout` does.
  const mergeWrite: WorkerGitMergeHost<RecordedGitRepository> = {
    authorityId,
    resolveCheckout: (scope, context) => writeCheckout(scope, context, 'own'),
    port: (checkout, context) => {
      const invocation = invocationOf(context);
      const commands = (cwd: string): ReturnType<typeof writeCommands> =>
        writeCommands(cwd, invocation);
      return {
        currentBranch: async () =>
          (
            await commands(checkout.path).succeeded({ kind: 'current-branch' })
          ).trim(),
        repositoryRoot: async () => {
          const root = await interruptibleListing(invocation.signal, () =>
            recordedRoot(checkout.path, checkout.recorded, invocation),
          );
          if (root === null) throw unresolved();
          return root;
        },
        localBranchExists: (root, branch) =>
          commands(root).probe({ kind: 'local-branch', branch }),
        baseWorktree: async (root, branch) => {
          const output = await commands(root).succeeded({
            kind: 'merge-worktree-list',
          });
          return (
            parseGitWorktreeListPorcelain(output).find(
              (entry) => entry.branchName === branch,
            )?.worktreePath ?? null
          );
        },
        temporaryWorktree: () => join(tmpdir(), `git-merge-${randomUUID()}`),
        addWorktree: (root, path, branch) =>
          commands(root).unlessCancelled({
            kind: 'merge-worktree-add',
            path,
            branch,
          }),
        isDirty: async (path) =>
          (await commands(path).succeeded({ kind: 'status' })).trim().length >
          0,
        merge: (path, branch) =>
          commands(path).unlessCancelled({ kind: 'merge-local', branch }),
        hasUnmergedPaths: async (path) =>
          (await commands(path).succeeded({ kind: 'porcelain-status' }))
            .split('\n')
            .some((line) => /^(U[UADM]|[ADM]U|DD|AA)/.test(line)),
        // Cleanup must run after cancellation, too.
        abort: async (path) => {
          await commands(path).succeeded({ kind: 'merge-abort' });
        },
        head: async (path) =>
          (await commands(path).succeeded({ kind: 'merge-head' })).trim(),
        removeWorktree: async (root, path) => {
          await commands(root).succeeded({
            kind: 'merge-worktree-remove',
            path,
          });
        },
      };
    },
  };

  async function repositoryKey(
    scope: WorkerGitRecordedRepositoryScope,
  ): Promise<string> {
    const location = recordedRepository(await readWorkspace(scope), scope);
    try {
      return await gitCommonDirKey(location, files);
    } catch {
      throw unresolved();
    }
  }

  const syncWrite = createRecordedWorkerGitSyncHost({
    authorityId,
    resolveCheckout: (scope, context) => writeCheckout(scope, context, 'own'),
    writes,
    stat: (absolutePath) => files.stat(absolutePath),
  });

  const facts: WorkerGitFactsHost<RecordedGitRepository> = {
    authorityId,
    servesFacts:
      options.os === 'darwin' ||
      options.os === 'linux' ||
      options.os === 'win32',
    resolveRepository: async (scope, context) => {
      if (scope.worktreeId !== undefined) {
        const path = await readCheckoutPath(
          scope,
          scope.repoId ?? WORKSPACE_ROOT_REPO_ID,
        );
        if (path === null) throw unresolved();
        return { path, recorded: [path] };
      }
      const record = await readWorkspace(scope);
      const configured = recordedRepositoryLocation(record, scope.repoId);
      if (configured === null) throw unresolved();
      const path = await referenceRoot(
        configured,
        record,
        invocationOf(context),
      );
      return { path, recorded: [path] };
    },
    read: (checkout, command, context) =>
      git.read(command, checkout.path, invocationOf(context)),
  };

  const actionCancellation =
    options.actionCancellation ?? createDaemonGitActionCancellationRegistry();

  function parseLsRemoteHeadBranch(stdout: string): string | null {
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^ref:\s+refs\/heads\/([^\t\r\n]+)\tHEAD$/.exec(
        line.trim(),
      );
      if (match?.[1]) {
        const parsed = parseGitBranchName(match[1]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  }

  async function unlinkConfinedUntrackedFile(
    checkoutPath: string,
    filePath: string,
  ): Promise<void> {
    // Windows: `C:name` is drive-relative and `name:stream` an NTFS stream.
    if (sep === '\\' && filePath.includes(':')) {
      throw new GitCheckoutWriteRefusal(
        'invalid_argument',
        'worker.git.checkoutWrite.invalidPath',
        'File path is not a plain checkout path.',
      );
    }
    const rootReal = await files.realpath(checkoutPath);
    const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
    const candidate = resolve(checkoutPath, filePath);
    const parentReal = await files
      .realpath(dirname(candidate))
      .catch(() => null);
    if (
      parentReal === null ||
      (parentReal !== rootReal && !parentReal.startsWith(rootPrefix))
    ) {
      throw new GitCheckoutWriteRefusal(
        'invalid_argument',
        'worker.git.checkoutWrite.invalidPath',
        'File path escapes the checkout root.',
      );
    }
    const targetName = basename(candidate);
    const relativeParentSegments =
      parentReal === rootReal
        ? []
        : parentReal.slice(rootPrefix.length).split(sep);
    const isGitMetadataSegment = (segment: string): boolean =>
      /^\.git[.\s]*$/i.test(segment) || /^git~\d+$/i.test(segment);
    if (
      isGitMetadataSegment(targetName) ||
      relativeParentSegments.some(isGitMetadataSegment)
    ) {
      throw new GitCheckoutWriteRefusal(
        'invalid_argument',
        'worker.git.checkoutWrite.invalidPath',
        'File path resolves inside .git metadata.',
      );
    }
    const target = join(parentReal, targetName);
    const info = await files.lstat(target).catch(() => null);
    if (info === null) return;
    if (info.isDirectory()) {
      throw new GitCheckoutWriteRefusal(
        'failed_precondition',
        'worker.git.checkoutWrite.invalidPath',
        'Cannot revert a directory as an untracked file.',
      );
    }
    const parentConfirm = await files
      .realpath(dirname(candidate))
      .catch(() => null);
    if (parentConfirm !== parentReal) {
      throw new GitCheckoutWriteRefusal(
        'invalid_argument',
        'worker.git.checkoutWrite.invalidPath',
        'File path changed while resolving confinement.',
      );
    }
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- target is confined inside the worktree checkout root (never worktree-data/code-review.json); remove when review host moves out of recorded-worker-git-hosts.
    await files.unlink(target);
  }

  const checkoutWrite: WorkerGitCheckoutWriteHost<
    RecordedGitCheckoutTarget,
    RecordedGitRepository
  > = {
    authorityId,
    resolveCheckout: async (scope, context) => {
      const record = await readWorkspace(scope);
      const { row } = await readWorktree(record, scope.worktreeId);
      const checkout = await recordedCheckout(record, scope, 'own');
      if (
        checkout.member === true &&
        (await isInsideAnotherCheckout(checkout.path, invocationOf(context)))
      )
        throw unresolved();
      return {
        ...checkout,
        workspaceId: scope.workspaceId,
        storageKey: worktreeStorageKeyOfRow(row),
      };
    },
    checkoutPort: (checkout, context) => {
      const invocation = invocationOf(context);
      const commands = writeCommands(checkout.path, invocation);
      return {
        revertFile: async ({ filePath, status, previousPath }) => {
          if (invocation.signal.aborted)
            throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
          switch (status) {
            case 'untracked':
              await unlinkConfinedUntrackedFile(checkout.path, filePath);
              return;
            case 'added':
            case 'copied':
              await commands.unlessCancelled({
                kind: 'remove-paths',
                paths: [filePath],
              });
              return;
            case 'renamed': {
              if (!previousPath) {
                throw new GitCheckoutWriteRefusal(
                  'invalid_argument',
                  'worker.git.checkoutWrite.invalidPath',
                  'previousPath is required for renamed files.',
                );
              }
              await commands.unlessCancelled({
                kind: 'restore-from-head',
                paths: [filePath, previousPath],
              });
              return;
            }
            case 'modified':
            case 'deleted':
            case 'type-changed':
            case 'unmerged':
              await commands.unlessCancelled({
                kind: 'restore-from-head',
                paths: [filePath],
              });
              return;
          }
        },
        restoreSnapshot: async ({ treeSha, headCommitSha }) => {
          if (invocation.signal.aborted)
            throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
          // Once the first destructive step begins, run the remaining steps
          // uninterrupted so a late cancel never leaves HEAD deleted or the
          // checkout half-restored.
          if (headCommitSha !== undefined) {
            await commands.succeeded({
              kind: 'reset-hard',
              ref: headCommitSha,
              disableHooks: true,
            });
          } else {
            const headExists = await commands.probe({ kind: 'head-sha' });
            if (headExists) {
              await commands.succeeded({
                kind: 'delete-head-ref',
                disableHooks: true,
              });
            }
            await commands.succeeded({
              kind: 'read-tree-empty',
              disableHooks: true,
            });
          }
          await commands.succeeded({
            kind: 'read-tree-reset',
            treeSha,
            disableHooks: true,
          });
          await commands.succeeded({
            kind: 'clean-fd',
            disableHooks: true,
          });
        },
        persistTurnRef: async ({ treeSha, pairStartTrees }) => {
          await commands.unlessCancelled({
            kind: 'update-turn-ref',
            namespace: 'trees',
            workspaceId: checkout.workspaceId,
            storageKey: checkout.storageKey,
            refSuffix: treeSha,
            treeSha,
          });
          for (const startTree of pairStartTrees ?? []) {
            if (invocation.signal.aborted)
              throw new GitBranchWriteInterrupted(
                'cancelled',
                CANCELLED_MESSAGE,
              );
            await commands
              .run({
                kind: 'update-turn-ref',
                namespace: 'pairs',
                workspaceId: checkout.workspaceId,
                storageKey: checkout.storageKey,
                refSuffix: `${startTree}-${treeSha}`,
                treeSha,
              })
              .catch(() => undefined);
          }
        },
        reset: async ({ ref, disableHooks }) => {
          await commands.unlessCancelled({
            kind: 'reset-hard',
            ref,
            ...(disableHooks !== undefined ? { disableHooks } : {}),
          });
        },
        clean: async ({ disableHooks }) => {
          await commands.unlessCancelled({
            kind: 'clean-fd',
            ...(disableHooks !== undefined ? { disableHooks } : {}),
          });
        },
        restorePaths: async ({ ref, paths }) => {
          await commands.unlessCancelled({
            kind: 'checkout-paths-from-ref',
            ref,
            paths,
          });
        },
        removePaths: async ({ paths }) => {
          await commands.unlessCancelled({
            kind: 'remove-paths',
            paths,
          });
        },
        applyPatch: async ({ patch, mode, unidiffZero }) => {
          if (invocation.signal.aborted)
            throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
          const output = await commands.run({
            kind: 'apply-patch',
            patch,
            mode,
            ...(unidiffZero !== undefined ? { unidiffZero } : {}),
          });
          if (output.exitCode === 0) {
            return { appliedWithConflicts: false };
          }
          if (mode === 'three-way') {
            const unmerged = await commands.run({ kind: 'unmerged-files' });
            if (unmerged.exitCode === 0 && unmerged.stdout.trim().length > 0) {
              return { appliedWithConflicts: true };
            }
          }
          throw new GitCheckoutWriteRefusal(
            'failed_precondition',
            'worker.git.checkoutWrite.patchRejected',
            mode === 'index'
              ? 'The patch could not be applied to the index.'
              : 'The patch could not be applied.',
            gitWriteExitError(output),
          );
        },
      };
    },
    resolveReferenceRepository: async (scope, context) => {
      const record = await readWorkspace(scope);
      const location = recordedRepository(record, scope);
      const path = await referenceRoot(location, record, invocationOf(context));
      return { path, recorded: [path] };
    },
    remoteAttachPort: (repository, context) => {
      const invocation = invocationOf(context);
      const commands = writeCommands(repository.path, invocation);
      return {
        attachRemote: async (remoteUrl) => {
          if (invocation.signal.aborted)
            throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
          const hasOrigin = await commands.probe({
            kind: 'remote-get-origin-url',
          });
          if (hasOrigin) {
            throw new GitCheckoutWriteRefusal(
              'failed_precondition',
              'worker.git.checkoutWrite.remoteAlreadyExists',
              'Repository already has an origin remote.',
            );
          }
          await commands.unlessCancelled({
            kind: 'remote-add-origin',
            remoteUrl,
          });
          let pullCompleted = false;
          try {
            await commands.unlessCancelled({
              kind: 'fetch-origin',
              prune: false,
            });
            let defaultBranch: string | null = null;
            const symbolic = await commands.run({
              kind: 'remote-symbolic-head',
            });
            if (symbolic.exitCode === 0) {
              const stripped = symbolic.stdout
                .trim()
                .replace(/^refs\/remotes\/origin\//, '');
              defaultBranch = parseGitBranchName(stripped);
            }
            if (defaultBranch === null) {
              const lsRemote = await commands.run({
                kind: 'ls-remote-symref-head',
              });
              if (lsRemote.exitCode === 0) {
                defaultBranch = parseLsRemoteHeadBranch(lsRemote.stdout);
              }
            }
            if (defaultBranch === null) {
              for (const name of ['main', 'master', 'develop']) {
                const candidate = parseGitBranchName(name);
                if (!candidate) continue;
                const exists = await commands.probe({
                  kind: 'remote-branch',
                  branch: candidate,
                });
                if (exists) {
                  defaultBranch = candidate;
                  break;
                }
              }
            }
            const currentBranchOut = await commands.run({
              kind: 'current-branch',
            });
            const currentBranch =
              currentBranchOut.exitCode === 0
                ? currentBranchOut.stdout.trim()
                : '';
            const countOut = await commands.run({
              kind: 'rev-list-head-count',
            });
            const commitCount =
              countOut.exitCode === 0
                ? Number.parseInt(countOut.stdout.trim(), 10) || 0
                : 0;
            if (defaultBranch !== null) {
              const strategy = commitCount <= 1 ? 'theirs' : 'ours';
              await commands.unlessCancelled({
                kind: 'pull-origin-allow-unrelated',
                branch: defaultBranch,
                strategy,
              });
              pullCompleted = true;
              await commands
                .run({
                  kind: 'push-origin-upstream',
                  ...(currentBranch === defaultBranch
                    ? {}
                    : { targetBranch: defaultBranch }),
                })
                .catch(() => undefined);
              return;
            }
            pullCompleted = true;
            await commands
              .run({ kind: 'push-origin-upstream' })
              .catch(() => undefined);
          } catch (error) {
            if (!pullCompleted) {
              await commands
                .run({ kind: 'merge-abort' })
                .catch(() => undefined);
              await commands
                .run({ kind: 'remote-remove-origin' })
                .catch(() => undefined);
            }
            throw error;
          }
        },
      };
    },
    cancelAction: ({ scope, operationId }, context) =>
      Promise.resolve(
        actionCancellation.cancel({
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          operationId,
          principal:
            context.caller.dispatchTagPrincipal ?? context.caller.principalId,
        }),
      ),
  };

  const review: RecordedReviewHost = {
    resolve: async (scope, context) => {
      const record = await readWorkspace(scope);
      // A cowork workspace and an unlisted worktree are refused here.
      const { home, row } = await readWorktree(record, scope.worktreeId);
      const storageKey = worktreeStorageKeyOfRow(row);
      if (!isValidId(storageKey)) throw unresolved();
      const statePath = codeReviewStatePath(
        join(record.base, 'worktree-data', storageKey),
      );
      if (record.type !== 'multi-repo')
        return {
          statePath,
          repos: [
            {
              repoId: SINGLE_REPO_REVIEW_ID,
              repoPath: home,
              trackedBaseBranch: trackedBase(row.trackedBaseBranch),
            },
          ],
        };
      const perRepo: unknown = row.trackedRepoBaseBranches;
      const entries = await healthSources(
        { record, worktreeId: scope.worktreeId, worktreePath: home },
        invocationOf(context),
      ).listRepositoryEntries();
      return {
        statePath,
        repos: entries.map(({ repoId, repoPath }) => ({
          repoId,
          repoPath,
          // Own entries only, as main's Object.entries read.
          trackedBaseBranch: trackedBase(
            typeof perRepo === 'object' &&
              perRepo !== null &&
              Object.prototype.hasOwnProperty.call(perRepo, repoId)
              ? Reflect.get(perRepo, repoId)
              : undefined,
          ),
        })),
      };
    },
    fingerprintReader: (context) =>
      daemonReviewFingerprintReader(git, invocationOf(context)),
  };

  async function resolveActivityDiffRepoPath(
    workspaceId: string,
    worktreeId: string,
    repoId: string | undefined,
  ): Promise<string> {
    let record: RecordedGitWorkspace;
    let loaded: Awaited<ReturnType<typeof readWorktree>>;
    try {
      record = await readWorkspace({ workspaceId, worktreeId });
      loaded = await readWorktree(record, worktreeId);
    } catch (error) {
      if (error instanceof WorkerGitScopeError) {
        throw new CanopyOperationError(
          {
            kind: 'capability_unavailable',
            message:
              'Worktree checkout root is unavailable for daemon diff read.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      throw error;
    }
    const { home } = loaded;
    const rootReal = await files.realpath(home).catch(() => null);
    if (!rootReal) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Worktree checkout root does not exist on disk.',
        retry: { kind: 'never' },
      });
    }
    if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID) {
      return rootReal;
    }
    if (record.type !== 'multi-repo' || !safeId(repoId)) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid repoId',
        retry: { kind: 'never' },
      });
    }
    const member = record.repos.find(({ id }) => id === repoId);
    if (!member) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid repoId',
        retry: { kind: 'never' },
      });
    }
    // Electron's `resolveContainedRepoPath` reads `repos/<repoId>`, and its
    // secret check names that folder: never a recorded or shared folder of
    // another member, so the bytes returned are the bytes it checks.
    const candidate = join(rootReal, 'repos', member.id);
    const repoReal = await files.realpath(candidate).catch(() => null);
    if (!repoReal) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid repoId',
        retry: { kind: 'never' },
      });
    }
    const normRoot = options.os === 'win32' ? rootReal.toLowerCase() : rootReal;
    const normRepo = options.os === 'win32' ? repoReal.toLowerCase() : repoReal;
    const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
    if (!normRepo.startsWith(prefix)) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid repoId',
        retry: { kind: 'never' },
      });
    }
    return repoReal;
  }

  // The activity handler imports nothing from this package: unsafe paths
  // are refused here, before the checkout resolves (CAN-9912).
  const checkActivityPath = (filePath: string): void => {
    if (!isSafeActivityRelativePath(filePath))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid filePath',
        retry: { kind: 'never' },
      });
  };
  const activityFileDiff: RecordedActivityFileDiffHost = {
    getFileDiff: async (
      { workspaceId, worktreeId, repoId, filePath, source, baseBranch },
      context,
    ) => {
      checkActivityPath(filePath);
      const repoPath = await resolveActivityDiffRepoPath(
        workspaceId,
        worktreeId,
        repoId,
      );
      return readWorkerActivityFileDiff({
        repoPath,
        filePath,
        source,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        host: {
          git,
          invocation: invocationOf(context),
          os: options.os,
          ...(options.windowsFs ? { windowsFs: options.windowsFs } : {}),
        },
      });
    },
    getTurnFileDiff: async (
      { workspaceId, worktreeId, repoId, filePath, startTree, endTree },
      context,
    ) => {
      checkActivityPath(filePath);
      const repoPath = await resolveActivityDiffRepoPath(
        workspaceId,
        worktreeId,
        repoId,
      );
      return readWorkerActivityTurnFileDiff({
        repoPath,
        filePath,
        startTree,
        endTree,
        host: {
          git,
          invocation: invocationOf(context),
          os: options.os,
          ...(options.windowsFs ? { windowsFs: options.windowsFs } : {}),
        },
      });
    },
  };

  return {
    facts,
    review,
    repoShadow: createRecordedRepoShadowHost(options, {
      files,
      writes,
      now,
      readWorkspace,
      readIndex,
      recordedLocations,
      recordedRepository,
      linkedMainRoot,
      defaultBranchFacts,
      invocationOf,
      unresolved,
    }),
    activityFileDiff,
    branchList,
    branchWrite,
    worktreeWrite,
    addBranchFacts,
    checkoutRegistered,
    isBranchNameAvailable,
    isValidBranchName,
    existingBranchFacts,
    resolveBase,
    syncWrite,
    commitPush: createRecordedWorkerGitCommitPushHost({
      authorityId,
      writes,
      resolveCheckout: (scope, context) => writeCheckout(scope, context, 'own'),
    }),
    mergeWrite,
    checkoutWrite,
    actionCancellation,
    remote,
    worktreeHealth,
    executable,
    diff,
    repositoryKey,
  };
}
