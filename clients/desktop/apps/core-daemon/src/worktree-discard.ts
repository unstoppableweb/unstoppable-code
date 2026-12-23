import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  parseGitBranchName,
  type GitRefName,
} from '@canopy/core-runtime/node/git/ref-name';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import {
  createWorktreeDiscardService,
  isArchiveRecoveryRefHeld,
  type WorktreeDiscardExecutorPort,
  type WorktreeDiscardGitPort,
  type WorktreeDiscardGitProbeResult,
  type WorktreeDiscardSnapshotInspection,
} from '@canopy/core-runtime/node/worktree/discard';
import {
  createCoreWorktreeDiscardDescribeModule,
  createCoreWorktreeDiscardExecuteModule,
} from '@canopy/core-runtime/node/worktree/discard-module';
import {
  evaluateStorageWrite,
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CORE_WORKTREE_DISCARD_GRANTS,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9912 L6: core-daemon host for `core.worktree.discard.describe`,
 * `core.workspace.delete.discard.describe`, and `core.worktree.discard`.
 *
 * Security & single-writer invariants:
 * - Only the launching desktop's proven peer receives these grants
 *   (`connectionCaller`); windows, renderer relays, agents, MCP, CLI, and
 *   unproven peers are refused before the handler and again inside it.
 * - Read-only describe operations (`core.worktree.discard.describe`,
 *   `core.workspace.delete.discard.describe`) are always composed on
 *   core-daemon across macOS, Linux, and Windows (`win32: true`) and honor
 *   `context.signal` cancellation throughout inspection and Git probes.
 * - The daemon directs the leased desktop's W5 effects. It never writes
 *   either legacy store itself. A direct executor requires full daemon
 *   ownership, independently of admission for a shared host.
 * - Snapshot ref cleanup uses the canonical `refs/app/archived-containers/`
 *   contract (including generation-qualified refs), enforces archive recovery
 *   holds and expected-commit compare-and-swap, and NEVER invokes
 *   `git worktree remove --force`, `git worktree prune`, or branch deletion.
 */

const GIT_PROBE_TIMEOUT_MS = 10_000;
const STATUS_PROBE_TIMEOUT_MS = 5_000;
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const ARCHIVED_GIT_REF_PREFIX = 'refs/app/archived-containers/';

function parseCommitObjectId(value: string): GitRefName | null {
  if (!GIT_OBJECT_ID_RE.test(value)) return null;
  return parseGitBranchName(value);
}
const DISCARD_OWNED_STORES = [
  'archived_containers',
  'w5_destructive_lifecycles',
] as const;

export const CORE_WORKTREE_DISCARD_DESCRIBE_CALLER_GRANTS = [
  CORE_WORKTREE_DISCARD_GRANTS.describe,
] as const;

export const CORE_WORKTREE_DISCARD_EXECUTE_CALLER_GRANTS = [
  CORE_WORKTREE_DISCARD_GRANTS.execute,
] as const;

export function isDaemonWorktreeDiscardExecuteAdmitted(
  platform: StorageHostPlatform,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return DISCARD_OWNED_STORES.every(
    (rowId) =>
      evaluateStorageWrite(rowId, 'daemon', ownership, platform).allowed,
  );
}

/** Both stores must admit the daemon. A legacy row still needs its W5 host. */
export function isDaemonRemovalHostAdmitted(
  platform: StorageHostPlatform,
  ownership: readonly StorageOwnershipRow[],
): boolean {
  return DISCARD_OWNED_STORES.every(
    (id) => evaluateDaemonStorageWrite(id, ownership, platform).allowed,
  );
}

type WorktreeDiscardGrant =
  (typeof CORE_WORKTREE_DISCARD_GRANTS)[keyof typeof CORE_WORKTREE_DISCARD_GRANTS];

function assertDesktopPeerCaller(
  context: CanopyHandlerContext,
  grant: WorktreeDiscardGrant,
  requireLease: boolean,
): void {
  if (requireLease && !context.lease) {
    throw new CanopyOperationError({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
  }
  if (
    context.caller.principalId !== CANOPY_DAEMON_LEASED_PRINCIPAL_ID ||
    context.caller.interfaceKind !== 'desktop' ||
    !context.caller.grants.includes(grant)
  ) {
    throw canopyPermissionDeniedError();
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'cancelled'
  ) {
    return true;
  }
  if (error instanceof Error && error.name === 'AbortError') return true;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ABORT_ERR';
}

function cancelledError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The worktree discard operation was cancelled.',
    retry: { kind: 'never' },
  });
}

function isolatedGitEnv(
  os: PlatformOperatingSystem,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os === 'win32' ? 'NUL' : '/dev/null',
    ...extra,
  };
}

function runGit(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
  signal?: AbortSignal,
): Promise<WorktreeDiscardGitProbeResult> {
  if (signal?.aborted) {
    return Promise.reject(cancelledError());
  }
  return new Promise((resolvePromise, reject) => {
    execFile(
      executable,
      [...args],
      {
        cwd,
        env,
        timeout,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ code: 0, stdout, stderr });
          return;
        }
        if (isAbortError(error, signal)) {
          reject(cancelledError());
          return;
        }
        const code: unknown = 'code' in error ? error.code : undefined;
        if (typeof code === 'number' && !error.killed) {
          resolvePromise({ code, stdout, stderr });
        } else {
          reject(
            error instanceof Error ? error : new Error('Git probe failed'),
          );
        }
      },
    );
  });
}

export function createDaemonWorktreeDiscardGitPort(options: {
  readonly dataRoot?: string;
  readonly os: PlatformOperatingSystem;
  readonly selectGitExecutable?: (signal: AbortSignal) => Promise<string>;
}): WorktreeDiscardGitPort {
  const resolveGit = async (signal?: AbortSignal): Promise<string> => {
    if (signal?.aborted) throw cancelledError();
    if (options.selectGitExecutable) {
      const timeout = AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        return await options.selectGitExecutable(combined);
      } catch (error) {
        if (isAbortError(error, signal)) throw cancelledError();
        // Minimal test compositions without a pre-selected git fall back to PATH git.
      }
    }
    return 'git';
  };

  const port: WorktreeDiscardGitPort = {
    async isGitUsable(signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) throw cancelledError();
      try {
        const executable = await resolveGit(signal);
        const run = await runGit(
          executable,
          ['--version'],
          process.cwd(),
          isolatedGitEnv(options.os),
          GIT_PROBE_TIMEOUT_MS,
          signal,
        );
        return run.code === 0 && /^git version /.test(run.stdout);
      } catch (error) {
        if (isAbortError(error, signal)) throw cancelledError();
        return false;
      }
    },

    async probeGitCommonDir(
      repoPath: string,
      ceiling: boolean,
      signal?: AbortSignal,
    ): Promise<WorktreeDiscardGitProbeResult | null> {
      if (signal?.aborted) throw cancelledError();
      try {
        const executable = await resolveGit(signal);
        return await runGit(
          executable,
          ['rev-parse', '--git-common-dir'],
          repoPath,
          isolatedGitEnv(
            options.os,
            ceiling ? { GIT_CEILING_DIRECTORIES: dirname(repoPath) } : {},
          ),
          GIT_PROBE_TIMEOUT_MS,
          signal,
        );
      } catch (error) {
        if (isAbortError(error, signal)) throw cancelledError();
        return null;
      }
    },

    async readUncommittedChanges(
      checkoutPath: string,
      signal?: AbortSignal,
    ): Promise<boolean | 'unknown'> {
      if (signal?.aborted) throw cancelledError();
      try {
        const executable = await resolveGit(signal);
        const run = await runGit(
          executable,
          [
            '--no-optional-locks',
            'status',
            '--porcelain',
            '--untracked-files=normal',
          ],
          checkoutPath,
          isolatedGitEnv(options.os, {
            GIT_CEILING_DIRECTORIES: dirname(checkoutPath),
          }),
          STATUS_PROBE_TIMEOUT_MS,
          signal,
        );
        return run.code === 0 ? run.stdout.trim().length > 0 : 'unknown';
      } catch (error) {
        if (isAbortError(error, signal)) throw cancelledError();
        return 'unknown';
      }
    },

    async readRef(
      repoPath: string,
      refName: string,
      signal?: AbortSignal,
    ): Promise<string | null> {
      if (signal?.aborted) throw cancelledError();
      const executable = await resolveGit(signal);
      const run = await runGit(
        executable,
        ['rev-parse', '--verify', '--quiet', '--end-of-options', refName],
        repoPath,
        isolatedGitEnv(options.os),
        GIT_PROBE_TIMEOUT_MS,
        signal,
      );
      if (run.code === 0) return run.stdout.trim();
      if (run.code === 1) return null;
      throw new Error(
        run.stderr.trim() || `Failed to read Git reference ${refName}.`,
      );
    },

    async inspectSnapshotRef({
      repoPath,
      refName,
      expectedCommit,
      signal,
    }): Promise<WorktreeDiscardSnapshotInspection> {
      if (signal?.aborted) throw cancelledError();
      const validatedRef = parseGitBranchName(refName);
      if (validatedRef === null) {
        throw new Error(`Invalid snapshot Git reference format: ${refName}.`);
      }
      const executable = await resolveGit(signal);
      const env = isolatedGitEnv(options.os);
      const formatCheck = await runGit(
        executable,
        ['check-ref-format', validatedRef],
        repoPath,
        env,
        GIT_PROBE_TIMEOUT_MS,
        signal,
      );
      if (formatCheck.code !== 0) {
        throw new Error(`Invalid snapshot Git reference format: ${refName}.`);
      }
      const existing = await port.readRef?.(repoPath, validatedRef, signal);
      const commitOid = GIT_OBJECT_ID_RE.test(expectedCommit)
        ? await port.readRef?.(repoPath, `${expectedCommit}^{commit}`, signal)
        : null;
      const commitPresent =
        GIT_OBJECT_ID_RE.test(expectedCommit) && commitOid === expectedCommit;
      return {
        ref:
          existing === null || existing === undefined
            ? 'absent'
            : existing === expectedCommit
              ? 'expected'
              : 'other',
        commitPresent,
      };
    },

    async deleteSnapshotRef({
      repoPath,
      refName,
      expectedCommit,
      signal,
    }): Promise<void> {
      if (signal?.aborted) throw cancelledError();
      if (!refName.startsWith(ARCHIVED_GIT_REF_PREFIX)) {
        throw new Error('Refusing to delete non-snapshot Git reference.');
      }
      if (options.dataRoot) {
        const held = await isArchiveRecoveryRefHeld({
          dataRoot: options.dataRoot,
          repoPath,
          refName,
          os: options.os,
          git: port,
          signal,
        });
        if (held) return;
      }
      const executable = await resolveGit(signal);
      const env = isolatedGitEnv(options.os);
      const before = await port.inspectSnapshotRef({
        repoPath,
        refName,
        expectedCommit,
        signal,
      });
      if (before.ref === 'absent') return;
      if (before.ref === 'other') {
        throw new Error('Snapshot reference points to an unexpected commit.');
      }
      const validatedRef = parseGitBranchName(refName);
      if (validatedRef === null) {
        throw new Error(`Invalid snapshot Git reference format: ${refName}.`);
      }
      const validatedCommit = parseCommitObjectId(expectedCommit);
      if (validatedCommit === null) {
        throw new Error('Snapshot reference points to an unexpected commit.');
      }
      const del = await runGit(
        executable,
        ['update-ref', '-d', validatedRef, validatedCommit],
        repoPath,
        env,
        GIT_PROBE_TIMEOUT_MS,
        signal,
      );
      if (del.code !== 0) {
        throw new Error(
          del.stderr.trim() || 'Failed to delete archived snapshot reference.',
        );
      }
      const after = await port.inspectSnapshotRef({
        repoPath,
        refName,
        expectedCommit,
        signal,
      });
      if (after.ref !== 'absent') {
        throw new Error('Snapshot reference remained present after deletion.');
      }
    },
  };

  return port;
}

function createReferenceRepoResolver(
  git: WorktreeDiscardGitPort,
): (repoPath: string, signal?: AbortSignal) => Promise<string> {
  return async (repoPath: string, signal?: AbortSignal): Promise<string> => {
    try {
      const probe = await git.probeGitCommonDir(repoPath, false, signal);
      if (!probe || probe.code !== 0) return repoPath;
      const commonDir = await realpath(resolve(repoPath, probe.stdout.trim()));
      return basename(commonDir) === '.git' ? dirname(commonDir) : repoPath;
    } catch (error) {
      if (isAbortError(error, signal)) throw cancelledError();
      return repoPath;
    }
  };
}

export interface DaemonWorktreeDiscardDescribeOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly selectGitExecutable?: (signal: AbortSignal) => Promise<string>;
  readonly git?: WorktreeDiscardGitPort;
  readonly canopyJson?: CanopyJsonSourcePort;
  readonly resolveReferenceRepoPath?: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string>;
}

export function createDaemonWorktreeDiscardDescribeModule(
  options: DaemonWorktreeDiscardDescribeOptions,
): RuntimeModule {
  const git =
    options.git ??
    createDaemonWorktreeDiscardGitPort({
      dataRoot: options.dataRoot,
      os: options.os,
      selectGitExecutable: options.selectGitExecutable,
    });
  const service = createWorktreeDiscardService({
    dataRoot: options.dataRoot,
    os: options.os,
    git,
    ...(options.canopyJson ? { canopyJson: options.canopyJson } : {}),
    resolveReferenceRepoPath:
      options.resolveReferenceRepoPath ?? createReferenceRepoResolver(git),
  });
  return createCoreWorktreeDiscardDescribeModule({
    describeWorktreeDiscard: async (params, context) => {
      assertDesktopPeerCaller(
        context,
        CORE_WORKTREE_DISCARD_GRANTS.describe,
        false,
      );
      return service.describeWorktreeDiscard({
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
        ...(params.retainedArchives !== undefined
          ? { retainedArchives: params.retainedArchives }
          : {}),
        ...(params.review ? { review: params.review } : {}),
        ...(params.ignoreInterruptedDeletion !== undefined
          ? { ignoreInterruptedDeletion: params.ignoreInterruptedDeletion }
          : {}),
        ...(params.inFlightOperationIds !== undefined
          ? { inFlightOperationIds: params.inFlightOperationIds }
          : {}),
        signal: context.signal,
      });
    },
    describeProjectDeletionDiscard: async (params, context) => {
      assertDesktopPeerCaller(
        context,
        CORE_WORKTREE_DISCARD_GRANTS.describe,
        false,
      );
      return service.describeProjectDeletionDiscard({
        workspaceId: params.workspaceId,
        ...(params.retainedArchives !== undefined
          ? { retainedArchives: params.retainedArchives }
          : {}),
        ...(params.inFlightOperationIds !== undefined
          ? { inFlightOperationIds: params.inFlightOperationIds }
          : {}),
        signal: context.signal,
      });
    },
  });
}

export interface DaemonWorktreeDiscardExecuteOptions extends DaemonWorktreeDiscardDescribeOptions {
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly executeDiscard?: WorktreeDiscardExecutorPort;
}

export function createDaemonWorktreeDiscardExecuteModule(
  options: DaemonWorktreeDiscardExecuteOptions,
): RuntimeModule {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const git =
    options.git ??
    createDaemonWorktreeDiscardGitPort({
      dataRoot: options.dataRoot,
      os: options.os,
      selectGitExecutable: options.selectGitExecutable,
    });
  const service = createWorktreeDiscardService({
    dataRoot: options.dataRoot,
    os: options.os,
    git,
    canopyJson: options.canopyJson,
    resolveReferenceRepoPath:
      options.resolveReferenceRepoPath ?? createReferenceRepoResolver(git),
    ...(options.executeDiscard
      ? { executeDiscard: options.executeDiscard }
      : {}),
  });
  return createCoreWorktreeDiscardExecuteModule({
    discardWorktree: async (params, context, execute) => {
      assertDesktopPeerCaller(
        context,
        CORE_WORKTREE_DISCARD_GRANTS.execute,
        true,
      );
      if (context.signal.aborted) {
        throw cancelledError();
      }
      if (
        !isDaemonRemovalHostAdmitted(options.os, ownership) ||
        (options.executeDiscard &&
          !isDaemonWorktreeDiscardExecuteAdmitted(options.os, ownership))
      ) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'Worktree discard execution is not admitted on this storage ownership configuration.',
          retry: { kind: 'never' },
        });
      }
      return service.discardWorktree(
        {
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
          confirmation: params.confirmation,
          ...(params.retainedArchives !== undefined
            ? { retainedArchives: params.retainedArchives }
            : {}),
          ...(params.inFlightOperationIds !== undefined
            ? { inFlightOperationIds: params.inFlightOperationIds }
            : {}),
          signal: context.signal,
        },
        execute,
      );
    },
  });
}
