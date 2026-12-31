import { join } from 'node:path';
import { isSea } from 'node:sea';
import {
  ghChildEnvironment,
  locateBundledGh,
  readGitHubCliStatusWithGh,
} from '@canopy/core-platform/bundled-gh';
import {
  canopyCancelledError,
  CanopyOperationError,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import {
  GIT_BRANCH_HEAD_CHANGED_MESSAGE,
  GitBranchWriteRefusal,
  parentBranchNames,
} from '@canopy/core-runtime/node/git/branch-writes';
import type { GitRepositoryRead } from '@canopy/core-runtime/node/git/repository-reads';
import type { GitRepositoryWritePort } from '@canopy/core-runtime/node/git/repository-writes';
import {
  parseGitHubCliStatusOutput,
  projectGitHubCliStatus,
} from '@canopy/core-runtime/node/github';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeCheckoutNameOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  createCoreWorktreeBranchNamingModule,
  type BranchNamingPreferencesSnapshot,
  type BranchNamingRenameRequest,
  type BranchNamingRepoCheckout,
  type CoreWorktreeBranchNamingHost,
} from '@canopy/core-runtime/node/worktree/branch-naming-run';
import type { WorktreeRepoEntriesLister } from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import {
  CORE_WORKTREE_BRANCH_NAMING_GRANTS,
  type CoreWorktreeBranchPrefixMode,
} from '@canopy/protocol/canopy-core';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_WORKTREE_BRANCH_NAMING_CALLER_GRANTS = [
  CORE_WORKTREE_BRANCH_NAMING_GRANTS.run,
] as const;

const ORIGIN_REF_PREFIX = 'refs/remotes/origin/';
const ORIGIN_HEAD_REF = 'refs/remotes/origin/HEAD';

export type GuardedWorktreeBranchRenamer = (
  request: BranchNamingRenameRequest,
) => Promise<void>;

export interface DaemonWorktreeBranchNamingOptions {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly listRepoEntries: WorktreeRepoEntriesLister;
  readonly readGit?: (
    read: GitRepositoryRead,
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly writeGit: () => GitRepositoryWritePort | undefined;
  readonly helperService: () => StructuredHelperService | undefined;
  readonly readPreferences: () => Promise<
    | {
        readonly branchNamingModel?: string;
        readonly branchNamingThinkingLevel?: ThinkingLevel;
        readonly branchNamingInstructions?: string;
        readonly branchNamePrefixMode?: CoreWorktreeBranchPrefixMode;
        readonly branchNameCustomPrefix?: string;
        readonly localMemoryEnabled?: boolean;
      }
    | undefined
  >;
  /**
   * Guarded W5 branch rename (`core.worktree.branch.rename` path): enforces
   * workspace/worktree admission, mutation fence, `expectedBranch` precondition,
   * and durable W5 recording. Fails closed when unavailable.
   */
  readonly guardedRename?: () => GuardedWorktreeBranchRenamer | undefined;
  /** Optional seam for tests; defaults to `gh auth status --json hosts`. */
  readonly readGitHubUsername?: (signal: AbortSignal) => Promise<string | null>;
  /** Authoritative GitHub PR branch history lookup (open, closed, or merged). */
  readonly hasPrBranchHistory?: (
    repoPath: string,
    branchName: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** Optional post-rename hook for isolated tests; production records inside `guardedRename`. */
  readonly recordBranchRename?: CoreWorktreeBranchNamingHost['recordBranchRename'];
  readonly timeoutMs?: number;
}

function defaultGitHubUsernameReader(
  environment: Readonly<Record<string, string | undefined>>,
): (signal: AbortSignal) => Promise<string | null> {
  return async (signal) => {
    const ghPath = locateBundledGh({
      isSea: isSea(),
      execPath: process.execPath,
      argv1: process.argv[1],
      platform: process.platform,
      arch: process.arch,
    });
    const run = await readGitHubCliStatusWithGh({
      ghPath,
      env: ghChildEnvironment(environment),
      signal,
    });
    const observation =
      run.kind === 'output' ? parseGitHubCliStatusOutput(run.stdout) : run;
    const projected = projectGitHubCliStatus(observation);
    return projected.state === 'connected'
      ? (projected.githubCli.login ?? null)
      : null;
  };
}

function parseOriginBranchRefs(branchRefsOutput: string): string[] {
  const names: string[] = [];
  for (const rawLine of branchRefsOutput.split('\n')) {
    const tab = rawLine.indexOf('\t');
    const refName = (tab >= 0 ? rawLine.slice(0, tab) : rawLine).trim();
    if (refName.startsWith(ORIGIN_REF_PREFIX) && refName !== ORIGIN_HEAD_REF) {
      const name = refName.slice(ORIGIN_REF_PREFIX.length);
      if (name.length > 0) names.push(name);
    }
  }
  return names;
}

function hasNamespaceConflictInRefs(
  originBranchNames: readonly string[],
  branchName: string,
  parents: readonly string[],
): boolean {
  const descendantPrefix = `${branchName}/`;
  return originBranchNames.some(
    (name) =>
      name === branchName ||
      name.startsWith(descendantPrefix) ||
      parents.includes(name),
  );
}

function isHeadChangedError(error: unknown, depth = 0): boolean {
  if (depth > 5 || error === null || error === undefined) return false;
  if (error instanceof GitBranchWriteRefusal) {
    return error.reason === 'head-changed';
  }
  if (error instanceof CanopyOperationError) {
    if (error.payload.code === 'worker.git.branch.headChanged') return true;
    if (
      error.payload.kind === 'conflict' &&
      error.payload.message === GIT_BRANCH_HEAD_CHANGED_MESSAGE
    ) {
      return true;
    }
    return isHeadChangedError(error.runtimeCause, depth + 1);
  }
  if (error instanceof Error && 'cause' in error) {
    return isHeadChangedError(error.cause, depth + 1);
  }
  return false;
}

/**
 * `core.worktree.branchNaming.run` daemon host (CAN-9912 L6):
 * resolves worktree checkouts, runs branch-naming model generation on the
 * daemon structured helper host, checks local/remote branch and PR-history
 * collisions, renames matching checkouts through the guarded W5 rename path
 * (`core.worktree.branch.rename` + `expectedBranch`), and durably records W5.
 */
export function createDaemonWorktreeBranchNamingModule(
  options: DaemonWorktreeBranchNamingOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();
  const readGitHubUsername =
    options.readGitHubUsername ??
    defaultGitHubUsernameReader(options.environment);
  // Bounded once-per-(request, repoPath) origin refresh so every suffix retry
  // checks fresh remote refs and namespaces without repeating `fetch origin`.
  const fetchedOriginBySignal = new WeakMap<AbortSignal, Set<string>>();
  const fetchOriginSucceededBySignal = new WeakMap<AbortSignal, Set<string>>();

  const requireWrites = (): GitRepositoryWritePort => {
    const writes = options.writeGit();
    if (!writes) {
      throw new Error('Git write host is unavailable on this daemon.');
    }
    return writes;
  };

  const hasOriginRemote = async (
    repoPath: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (!options.readGit) return false;
    try {
      const url = await options.readGit(
        { kind: 'origin-url' },
        repoPath,
        signal,
      );
      return url.trim().length > 0;
    } catch (error) {
      if (signal.aborted) throw error;
      return false;
    }
  };

  const refreshOriginOnce = async (
    writes: GitRepositoryWritePort,
    repoPath: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    let attempted = fetchedOriginBySignal.get(signal);
    if (!attempted) {
      attempted = new Set<string>();
      fetchedOriginBySignal.set(signal, attempted);
    }
    let succeeded = fetchOriginSucceededBySignal.get(signal);
    if (!succeeded) {
      succeeded = new Set<string>();
      fetchOriginSucceededBySignal.set(signal, succeeded);
    }
    if (attempted.has(repoPath)) {
      return succeeded.has(repoPath);
    }
    attempted.add(repoPath);
    const out = await writes
      .run({ kind: 'fetch-origin-bounded' }, repoPath, undefined, signal)
      .catch((error: unknown) => {
        if (signal.aborted) throw error;
        return { exitCode: 1, stdout: '' };
      });
    if (out.exitCode === 0) {
      succeeded.add(repoPath);
      return true;
    }
    return false;
  };

  const host: CoreWorktreeBranchNamingHost = {
    dataRoot: options.dataRoot,
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    helperService: options.helperService,
    readGitHubUsername,
    readPreferences: async (): Promise<BranchNamingPreferencesSnapshot> => {
      const prefs = await options.readPreferences().catch(() => undefined);
      if (!prefs) return {};
      return {
        ...(prefs.branchNamingModel !== undefined && {
          model: prefs.branchNamingModel,
        }),
        ...(prefs.branchNamingThinkingLevel !== undefined && {
          thinkingLevel: prefs.branchNamingThinkingLevel,
        }),
        ...(prefs.branchNamingInstructions !== undefined && {
          instructions: prefs.branchNamingInstructions,
        }),
        ...(prefs.branchNamePrefixMode !== undefined && {
          branchNamePrefixMode: prefs.branchNamePrefixMode,
        }),
        ...(prefs.branchNameCustomPrefix !== undefined && {
          branchNameCustomPrefix: prefs.branchNameCustomPrefix,
        }),
        ...(prefs.localMemoryEnabled !== undefined && {
          localMemoryEnabled: prefs.localMemoryEnabled,
        }),
      };
    },
    resolveWorktree: async (workspaceId, worktreeId, signal) => {
      if (signal.aborted) return null;
      let document: unknown = null;
      let multiRepo = false;
      try {
        const manifest = await manifests.read(workspaceId);
        const normalized =
          options.normalizer.normalizeWorkspaceConfig(manifest).config;
        multiRepo = normalized.type === 'multi-repo';
        if (manifest.authority === 'ok') document = manifest.document;
      } catch {
        multiRepo = false;
      }

      let worktreeName = worktreeId;
      let folderName = worktreeCheckoutName(workspaceId, worktreeId);
      try {
        const file = await readNodeW5File(
          join(workspacesRoot, workspaceId, 'worktrees.json'),
        );
        const list = readWorktreeList(file, workspaceId);
        if (list.authority === 'ok') {
          const row = list.worktrees.find((item) => item.uuid === worktreeId);
          if (row) {
            worktreeName = worktreeNameOf(row);
            folderName = worktreeCheckoutNameOfRow(row);
          }
        }
      } catch {
        // Fall back to worktreeId when worktree list is absent.
      }

      const worktreesDir = worktreeCheckoutRootOfManifest(document);
      const checkoutDir = join(
        workspacesRoot,
        workspaceId,
        worktreesDir,
        folderName,
      );

      let checkouts: BranchNamingRepoCheckout[];
      if (multiRepo) {
        const listed = await options
          .listRepoEntries(workspaceId, worktreeId)
          .catch(() => []);
        checkouts = listed.map((entry) => ({
          repoId: entry.repoId,
          repoPath: entry.repoPath,
        }));
      } else {
        checkouts = [{ repoPath: checkoutDir }];
      }

      return { worktreeName, multiRepo, checkouts };
    },
    readCurrentBranch: async (repoPath, signal) => {
      const writes = requireWrites();
      const out = await writes.run(
        { kind: 'current-branch' },
        repoPath,
        undefined,
        signal,
      );
      if (out.exitCode === 0) {
        const trimmed = out.stdout.trim();
        return trimmed === 'HEAD' ? '' : trimmed;
      }
      // Fall back to `symbolic-ref --quiet HEAD` so unborn branches resolve
      // the same way desktop `getCurrentBranch` and `worker.git.branch.rename` do.
      const symbolic = await writes.run(
        { kind: 'symbolic-head' },
        repoPath,
        undefined,
        signal,
      );
      if (symbolic.exitCode !== 0) return '';
      const ref = symbolic.stdout.trim();
      return ref.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length)
        : '';
    },
    validateBranchName: async (repoPath, branchName, signal) => {
      const writes = requireWrites();
      const out = await writes
        .run(
          { kind: 'check-branch-name', name: branchName },
          repoPath,
          undefined,
          signal,
        )
        .catch(() => ({ exitCode: 1, stdout: '' }));
      return out.exitCode === 0;
    },
    isLocalBranchAvailable: async (repoPath, branchName, signal) => {
      const writes = requireWrites();
      const [exact, under] = await Promise.all([
        writes
          .run(
            { kind: 'local-branch', branch: branchName },
            repoPath,
            undefined,
            signal,
          )
          .catch(() => ({ exitCode: 1, stdout: '' })),
        writes
          .run(
            { kind: 'local-branches-under', name: branchName },
            repoPath,
            undefined,
            signal,
          )
          .catch(() => ({ exitCode: 1, stdout: '' })),
      ]);
      if (exact.exitCode === 0) return false;
      if (under.exitCode === 0 && under.stdout.trim().length > 0) return false;
      for (const parent of parentBranchNames(branchName)) {
        const parentCheck = await writes
          .run(
            { kind: 'local-branch', branch: parent },
            repoPath,
            undefined,
            signal,
          )
          .catch(() => ({ exitCode: 1, stdout: '' }));
        if (parentCheck.exitCode === 0) return false;
      }
      return true;
    },
    hasRemoteConflict: async (repoPath, branchName, signal) => {
      if (signal.aborted) throw canopyCancelledError();
      const writes = requireWrites();
      const parents = parentBranchNames(branchName);

      // 1. Refresh origin refs once per request when origin is configured so
      //    unfetched remote branches and parent/descendant namespaces are seen.
      const hasOrigin = await hasOriginRemote(repoPath, signal);
      let fetchedAll = false;
      if (hasOrigin) {
        fetchedAll = await refreshOriginOnce(writes, repoPath, signal);
      }

      // 2. Check cached (and newly fetched) origin refs for exact, descendant
      //    (`<branch>/*`), and parent (`<parent>`) namespace conflicts.
      if (options.readGit) {
        const branchRefsOutput = await options
          .readGit({ kind: 'branch-refs' }, repoPath, signal)
          .catch((error: unknown) => {
            if (signal.aborted) throw error;
            return '';
          });
        if (branchRefsOutput.length > 0) {
          const originNames = parseOriginBranchRefs(branchRefsOutput);
          if (hasNamespaceConflictInRefs(originNames, branchName, parents)) {
            return true;
          }
        }
      }

      // 3. Also probe exact and parent remote-tracking refs directly via writes.
      const remoteExact = await writes
        .run(
          { kind: 'remote-branch', branch: branchName },
          repoPath,
          undefined,
          signal,
        )
        .catch(() => ({ exitCode: 1, stdout: '' }));
      if (remoteExact.exitCode === 0) return true;

      for (const parent of parents) {
        const remoteParent = await writes
          .run(
            { kind: 'remote-branch', branch: parent },
            repoPath,
            undefined,
            signal,
          )
          .catch(() => ({ exitCode: 1, stdout: '' }));
        if (remoteParent.exitCode === 0) return true;
      }

      // 4. For single-branch clones or when bounded `fetch origin` did not run,
      //    explicitly probe the exact candidate and parent refs on origin.
      if (hasOrigin && !fetchedAll) {
        for (const refCandidate of [branchName, ...parents]) {
          if (signal.aborted) throw canopyCancelledError();
          const fetched = await writes
            .run(
              { kind: 'fetch-origin-branch', branch: refCandidate },
              repoPath,
              undefined,
              signal,
            )
            .catch((error: unknown) => {
              if (signal.aborted) throw error;
              return { exitCode: 1, stdout: '' };
            });
          if (fetched.exitCode === 0) return true;
        }
      }

      // 5. Check authoritative GitHub PR history (open, closed, or merged).
      if (options.hasPrBranchHistory) {
        try {
          if (await options.hasPrBranchHistory(repoPath, branchName, signal)) {
            return true;
          }
        } catch (error) {
          if (signal.aborted) throw error;
          return false;
        }
      }
      return false;
    },
    renameBranch: async (request) => {
      if (request.signal.aborted) throw canopyCancelledError();
      const guarded = options.guardedRename?.();
      if (!guarded) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: 'core.worktree.branchNaming.unavailable',
          message:
            'Guarded worktree branch rename is unavailable on this daemon.',
          retry: { kind: 'never' },
        });
      }
      try {
        await guarded(request);
        return 'renamed';
      } catch (error) {
        if (isHeadChangedError(error)) {
          return 'head_changed';
        }
        throw error;
      }
    },
    ...(options.recordBranchRename && {
      recordBranchRename: options.recordBranchRename,
    }),
  };

  return createCoreWorktreeBranchNamingModule(host);
}
