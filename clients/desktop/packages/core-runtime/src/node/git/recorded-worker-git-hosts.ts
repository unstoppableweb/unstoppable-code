import { selectGitDefaultBranch } from './default-branch';
import { selectAvailableGitBranchName } from './branch-writes';
import { addGitWorktree } from './worktree-writes';
import { readGitHeadState } from './head-state';
import type { WorkerGitWorktreeWriteHost } from './worker-git-worktree-writes';
import type { WorkerGitFactsHost } from './worker-git-facts';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isUnreadablePathError } from '../filesystem/unreadable-path-error';
import type {
  CanopyWorkspaceScope,
  WorkerGitExecutableIssue,
  WorkerGitExecutableSource,
  WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';
import {
  getGitExecutableDetectionMode,
  getGitExecutableRequirement,
} from '@canopy/protocol/git-executable';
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
} from '../w5/worktree-storage-keys';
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
  readonly files?: Partial<WorkerGitRecordFiles>;
  readonly now?: () => Date;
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

export interface RecordedWorkerGitHosts {
  readonly worktreeWrite: WorkerGitWorktreeWriteHost;
  readonly branchList: WorkerGitBranchListHost<RecordedGitRepository>;
  readonly branchWrite: WorkerGitBranchWriteHost<
    RecordedGitRepository,
    RecordedBranchRepository
  >;
  /** `worker.git.fetch` and `worker.git.pull`, on the branch writes' checkouts. */
  readonly syncWrite: WorkerGitSyncWriteHost<RecordedGitRepository>;
  readonly commitPush: WorkerGitCommitPushHost<RecordedGitRepository>;
  readonly mergeWrite: WorkerGitMergeHost<RecordedGitRepository>;
  readonly remote: WorkerGitRemoteHost<string>;
  readonly worktreeHealth: WorkerGitWorktreeHealthHost<RecordedGitWorktree>;
  readonly executable: WorkerGitExecutableHost;
  /** Changed files only: no patch reads, so `paths` is refused (CAN-4103). */
  readonly diff: WorkerGitDiffHost<string>;
  /** The CAN-6803 merge-base and publication facts. */
  readonly facts: WorkerGitFactsHost<RecordedGitRepository>;
}

/** A repository a workspace record names. */
export interface RecordedGitRepo {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string | null;
}

/** One tracked workspace's record, as these hosts read it. */
/** A recorded repository a branch delete runs in, with its workspace record. */
export interface RecordedBranchRepository {
  readonly path: string;
  readonly record: RecordedGitWorkspace;
}

export interface RecordedGitWorkspace {
  readonly workspaceId: string;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly base: string;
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

const NODE_FILES: WorkerGitRecordFiles = {
  readRecord: readRecordFile,
  readText: (absolutePath) => readFile(absolutePath, 'utf8'),
  stat: (absolutePath) => stat(absolutePath),
  lstat: (absolutePath) => lstat(absolutePath),
  readDirectory: (absolutePath) =>
    readdir(absolutePath, { withFileTypes: true }),
  realpath: (absolutePath) => realpath(absolutePath),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The scope reader's workspace and worktree id rule.
function safeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 512 &&
    /^[a-z0-9][a-z0-9-]*$/.test(value)
  );
}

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

/**
 * `worker.git.*` hosts over canonical workspace records and a read-only Git
 * host: every repository location comes from a tracked record, and a root
 * derived from Git output is used only when the records name it. Reads only:
 * no Canopy store, ref or preference is written.
 */
export function createRecordedWorkerGitHosts(
  options: RecordedWorkerGitHostsOptions,
): RecordedWorkerGitHosts {
  const { dataRoot, authorityId, recordsTargetId, git } = options;
  if (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot)
    throw new Error('Recorded Git hosts require a canonical data root.');
  if (authorityId.trim() === '' || recordsTargetId.trim() === '')
    throw new Error('Recorded Git hosts require an authority and a target.');
  const files: WorkerGitRecordFiles = { ...NODE_FILES, ...options.files };
  const now = options.now ?? ((): Date => new Date());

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

  /** The one readable index entry for `workspaceId`. */
  async function indexEntry(
    workspaceId: string,
  ): Promise<RecordedGitWorkspace['type']> {
    const index = readWorkspaceIndex(
      await files.readRecord(join(dataRoot, 'workspaces', 'index.json')),
      () => undefined,
    );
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
  ): Promise<RecordedGitWorkspace> {
    const selector = checkSelectors(scope);
    const workspaceId = scope.workspaceId ?? '';
    const type = await indexEntry(workspaceId);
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
      repoPath: type === 'single-repo' ? usablePath(config.repoPath) : null,
      sourceRepoPath: usablePath(config.sourceRepoPath),
      repos: recordedRepos(config),
    };
  }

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
   * The main repository root Git names for `checkout` (desktop's
   * `getRepoRootFromWorktree`), as the recorded location it matches; `null`
   * when no recorded location, or `checkout` itself, is that root.
   */
  async function recordedRoot(
    checkout: string,
    recorded: readonly string[],
    invocation: GitRepositoryReadInvocation,
  ): Promise<string | null> {
    const commonDir = firstLine(
      await git.read({ kind: 'common-dir' }, checkout, invocation),
    );
    const resolved = isAbsolute(commonDir)
      ? commonDir
      : join(checkout, commonDir);
    const root = dirname(resolved.replace(/[/\\]worktrees[/\\][^/\\]+$/, ''));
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
      home: join(record.base, 'worktrees', worktreeCheckoutNameOfRow(row)),
      row,
    };
  }

  const read = (
    kind: 'origin-url' | 'remote-names' | 'git-dir' | 'remote-head',
    cwd: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> => git.read({ kind }, cwd, invocation);

  function defaultBranchFacts(
    path: string,
    invocation: GitRepositoryReadInvocation,
  ): GitDefaultBranchFacts {
    const { signal } = invocation;
    return {
      // Recorded freshness is the in-process projection's; this host reads
      // no Canopy store.
      readHint: () => Promise.resolve(null),
      readRemoteHead: async () =>
        (await read('remote-head', path, invocation)).match(
          /^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m,
        )?.[1] ?? null,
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
        defaultBranchFacts: defaultBranchFacts(checkout.path, invocation),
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
  };

  const writes = options.writes ?? UNAVAILABLE_WRITES;

  /**
   * The write host's commands in `cwd`. A write host that is stopping or has
   * no Git interrupts the change instead of answering. No write takes a
   * signal, but after a cancel an effect that has not started does not start.
   * Every command runs with the request's forwarded environment (CAN-5496).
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
    readonly probe: (write: GitRepositoryWrite) => Promise<boolean>;
  } {
    const run = async (
      write: GitRepositoryWrite,
    ): Promise<GitRepositoryWriteOutput> => {
      try {
        return await writes.run(write, cwd, environment);
      } catch (error) {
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
    const succeeded = async (write: GitRepositoryWrite): Promise<string> => {
      const output = await run(write);
      if (output.exitCode !== 0) throw gitWriteExitError(output);
      return output.stdout;
    };
    return {
      run,
      succeeded,
      // The caller was already answered `cancelled`: a fetch or effect that
      // has not started does not start. A started one still runs to its end.
      unlessCancelled: async (write) => {
        if (signal.aborted)
          throw new GitBranchWriteInterrupted('cancelled', CANCELLED_MESSAGE);
        await succeeded(write);
      },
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
    const { unlessCancelled } = writeCommands(repository, invocation);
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

  const worktreeWrite: WorkerGitWorktreeWriteHost = {
    authorityId,
    resolve: async (scope, context, operation) => {
      const record = await readWorkspace(scope);
      if (operation === 'remove' && scope.worktreeId !== undefined)
        await readWorktree(record, scope.worktreeId);
      const configured = recordedRepository(record, scope);
      const invocation = invocationOf(context);
      // Mutations (including their prerequisite reads) finish once admitted.
      const mutationInvocation = {
        ...invocation,
        signal: new AbortController().signal,
      };
      const repository = await referenceRoot(
        configured,
        record,
        mutationInvocation,
      );
      const commands = writeCommands(repository, mutationInvocation);
      const target =
        scope.worktreeId === undefined
          ? undefined
          : join(
              record.base,
              'worktrees',
              worktreeCheckoutName(record.workspaceId, scope.worktreeId),
              ...(scope.repoId !== undefined &&
              scope.repoId !== WORKSPACE_ROOT_REPO_ID
                ? ['repos', scope.repoId]
                : []),
            );
      const requireTarget = (): string => {
        if (!target) throw unresolved();
        return target;
      };
      return {
        add: (branch) =>
          addGitWorktree(
            {
              fetch: async () => {
                try {
                  await commands.succeeded({
                    kind: 'fetch-origin',
                    prune: false,
                  });
                } catch (error) {
                  if (error instanceof GitBranchWriteInterrupted) throw error;
                }
              },
              defaultBranch: async () =>
                (
                  await selectGitDefaultBranch(
                    defaultBranchFacts(repository, mutationInvocation),
                    { now: now().getTime() },
                  )
                ).defaultBranch,
              localBranchExists: (branch) =>
                commands.probe({ kind: 'local-branch', branch }),
              availableBranchName: (name) =>
                selectAvailableGitBranchName(
                  branchWritePort(
                    { path: repository, recorded: [repository] },
                    mutationInvocation,
                  ),
                  name,
                ),
              add: async (branch, startPoint, create) => {
                await commands.succeeded({
                  kind: 'worktree-add',
                  path: requireTarget(),
                  branch,
                  startPoint,
                  create,
                });
              },
            },
            branch,
          ),
        remove: async () => {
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
    resolveWorktree: async ({ scope }) => {
      const record = await readWorkspace(scope);
      if (record.type === 'cowork') throw unresolved();
      // The check reports a missing worktree; it needs no list row.
      return {
        record,
        worktreeId: scope.worktreeId,
        worktreePath: join(
          record.base,
          'worktrees',
          worktreeCheckoutName(record.workspaceId, scope.worktreeId),
        ),
      };
    },
    sources: (worktree, context) =>
      healthSources(worktree, invocationOf(context)),
  };

  const mode = getGitExecutableDetectionMode(options.os, options.arch);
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
      return {
        status: { ...status, ready: false, version: null, source: 'not-found' },
        issue: issueOf(facts),
      };
    },
  };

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

  const syncWrite = createRecordedWorkerGitSyncHost({
    authorityId,
    resolveCheckout: (scope, context) => writeCheckout(scope, context, 'own'),
    writes,
    stat: (absolutePath) => files.stat(absolutePath),
  });

  const facts: WorkerGitFactsHost<RecordedGitRepository> = {
    authorityId,
    servesFacts: options.os === 'darwin' || options.os === 'linux',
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

  return {
    facts,
    branchList,
    branchWrite,
    worktreeWrite,
    syncWrite,
    commitPush: createRecordedWorkerGitCommitPushHost({
      authorityId,
      writes,
      resolveCheckout: (scope, context) => writeCheckout(scope, context, 'own'),
    }),
    mergeWrite,
    remote,
    worktreeHealth,
    executable,
    diff,
  };
}
