import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { readLocalSandboxEnabled } from '@canopy/core-platform/local-sandbox/labs-choice';
import type { W5HostedWorktreeCreateModuleOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-create-module';
import {
  resolveWorktreeStoreRoots,
  worktreeStorePath,
} from '@canopy/core-runtime/node/worktree/storage-layout';
import {
  generateUniqueWorktreeName,
  isClaimableWorktreeName,
} from '@canopy/core-runtime/node/w5/worktree-identity';
import { collectReservedWorktreeNames } from '@canopy/core-runtime/node/worktree/worktree-name-reservations';
import { readWorkspaceManifest } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  worktreeCheckoutPathOf,
  worktreeCheckoutsRootOf,
} from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { CanopyRuntimeMode } from '@canopy/protocol';
import { GIT_WRITE_WAIT_CEILING_MS } from './git-repository-chain';
import type { DaemonPreferenceDocument } from './preferences';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  GitRepositoryReader,
  GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import {
  createDaemonWorktreeRepairReach,
  type DaemonWorktreeRepairInputs,
} from './worktree-repair-host';

/*
 * The daemon's reach for `core.worktree.create` (CAN-10304 C1a): the options
 * the create module takes (C1A-INTERFACE §3a), from the inputs repair's reach
 * takes plus the create's own reads. The module decides everything; this
 * file only binds the daemon's ports.
 *
 * Kept for falcon's harness (eagle, Dec 17):
 * - Git runs from the daemon's PATH or the call's forwarded
 *   `_execution.childEnvironment`, never an absolute path: the add goes
 *   through `worker.git.worktree.add`, as repair's does.
 * - `deleteBranchOnArchive` is `readTyped()` over `<data root>/preferences.json`;
 *   only an `ok` read that is on deletes, and an absent, unreadable or
 *   throwing read is `'unknown'`, which keeps the branch.
 */

/**
 * The worker writes a create (and its cancel's branch delete) dispatches.
 * Never `worker.git.worktree.remove`: the instruction guard refuses it for
 * every caller, and the cancel removes its checkouts through a dedicated
 * in-process port instead (eagle's ruling (b), Dec 17).
 */
const CREATE_WORKER_INSTRUCTIONS: ReadonlySet<string> = new Set([
  'worker.git.worktree.add',
  'worker.git.branch.delete',
]);

/** A branch delete's `deletion.kind`, or undefined when it has none. */
function deletionKind(params: unknown): unknown {
  if (typeof params !== 'object' || params === null) return undefined;
  const deletion: unknown = Reflect.get(params, 'deletion');
  if (typeof deletion !== 'object' || deletion === null) return undefined;
  return Reflect.get(deletion, 'kind');
}

/**
 * The prefix generated worktree names carry: the desktop's
 * `getWorktreeIdClaimPrefix`, from the mode the daemon was started in.
 */
export function daemonWorktreeNamePrefix(mode: CanopyRuntimeMode): string {
  return mode === 'dev' ? 'dev-' : '';
}

/**
 * The reservation probe's Git runner: only the registered-worktree listing,
 * as the daemon's typed read. The wire create reserves no branch names (as
 * the desktop's wire create), so any other command refuses: fail closed.
 * CAN-10537: it runs with the request's environment, as the admission and
 * the add do, so a repository the request's Git trusts is listed, not refused.
 */
function probeGitRunner(
  git: GitRepositoryReader,
  context: CanopyHandlerContext,
): (args: string[], cwd: string) => Promise<string> {
  return (args, cwd) => {
    if (args.join(' ') !== 'worktree list --porcelain')
      return Promise.reject(
        new Error('The worktree name probe runs only `git worktree list`.'),
      );
    // The read is bounded by its own Git timeout; nothing cancels a probe.
    return git.read({ kind: 'worktree-list' }, cwd, {
      signal: new AbortController().signal,
      environment: context.execution?.childEnvironment,
    });
  };
}

/** What the daemon's composition hands the create module. */
export type DaemonWorktreeCreateReach = Omit<
  W5HostedWorktreeCreateModuleOptions,
  'host' | 'getReceiptStore' | 'pathFlavor' | 'guard'
>;

interface DaemonWorktreeCreateInputs extends DaemonWorktreeRepairInputs {
  readonly createGitHosts: DaemonWorktreeCreateReach['git'];
  /** The daemon runtime's dispatcher, for the create's worker writes. */
  readonly dispatch: (
    operation: string,
    params: unknown,
    context: Pick<CanopyHandlerContext, 'caller' | 'metadata' | 'execution'>,
  ) => Promise<unknown>;
  /** The recorded hosts' Git write port, for the cancel's checkout removal. */
  readonly writes: GitRepositoryWritePort;
  /**
   * Holds a repository on the daemon's Git chain by its path alone (eagle's
   * ruling (a)); only the cancel's checkout removal takes it.
   */
  readonly holdRepository: (
    repositoryPath: string,
    signal: AbortSignal,
  ) => Promise<() => void>;
  /** The daemon's preferences document; absent before it activates. */
  readonly preferences: () => DaemonPreferenceDocument | undefined;
  /** The recorded hosts' repository key: the common directory an add for a scope runs in. */
  readonly repositoryKey: (scope: {
    readonly workspaceId: string;
    readonly repoId?: string;
  }) => Promise<string>;
  /** The same key for a repository path, over the same record files. */
  readonly repositoryKeyOf: (repositoryPath: string) => Promise<string>;
  /** The mode the daemon was started in; names a worktree's prefix. */
  readonly runtimeMode: CanopyRuntimeMode;
  /** The daemon's Git reads, for the name reservation probe. */
  readonly gitReads: GitRepositoryReader;
}

/** Whether anything is at `path`; any lstat failure but ENOENT counts as present. */
async function pathPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }
}

export function createDaemonWorktreeCreateReach(
  inputs: DaemonWorktreeCreateInputs,
): DaemonWorktreeCreateReach {
  const repair = createDaemonWorktreeRepairReach(inputs);
  const prefix = daemonWorktreeNamePrefix(inputs.runtimeMode);
  const lifecycle: DaemonWorktreeCreateReach['lifecycle'] = {
    /*
     * The cancel's checkout removal (eagle's rulings (a) and (b), Dec 17-18):
     * exactly the checkout and repository the add resolved, never re-read
     * from the row, which an archive may already have removed. In process,
     * so the instruction guard's routing refusal stays fail-closed for every
     * wire caller; held on the repository's Git chain by path, bounded by
     * the Git write ceiling. As the desktop's safeRemoveWorktree: a forced
     * `git worktree remove`, and on failure the folder removed and a
     * best-effort prune. Both are idempotent, so an archive racing the same
     * path is fine. The module calls it only from cancel(), for checkouts
     * this call added.
     */
    removeAddedCheckout: async (added, context) => {
      const environment = context.execution?.childEnvironment;
      const release = await inputs.holdRepository(
        added.repositoryPath,
        AbortSignal.timeout(GIT_WRITE_WAIT_CEILING_MS),
      );
      try {
        // The port resolves a non-zero Git exit; only a host failure rejects.
        const removed = await inputs.writes
          .run(
            { kind: 'worktree-remove', path: added.checkoutPath },
            added.repositoryPath,
            environment,
          )
          .then(
            (output) => output.exitCode === 0,
            () => false,
          );
        if (!removed) {
          // Best effort: the check below decides.
          await rm(added.checkoutPath, { recursive: true, force: true }).catch(
            () => undefined,
          );
          await inputs.writes
            .run({ kind: 'worktree-prune' }, added.repositoryPath, environment)
            .catch(() => undefined);
        }
      } finally {
        release();
      }
      // osprey w83 (D19): the module removes the row only after this
      // returns, so a checkout still on disk (even a dangling link) must
      // fail the removal and leave the row for repair.
      if (await pathPresent(added.checkoutPath))
        throw new Error('The added checkout is still on disk.');
    },
    // Named, never spread: the module binds the configured repository
    // itself (like for like, as repair's module does), so no repository
    // binding of repair's reach may ride along (heron W1).
    dataRoot: repair.lifecycle.dataRoot,
    workerQuery: repair.lifecycle.workerQuery,
    addBranchFacts: repair.lifecycle.addBranchFacts,
    locate: repair.lifecycle.locate,
    makeDirectory: repair.lifecycle.makeDirectory,
    // heron B1: one repository by its common directory, so a linked
    // checkout of the admitted repository still matches.
    isAddRepository: async (target, expectedRepositoryPath) => {
      const [resolved, expected] = await Promise.all([
        inputs.repositoryKey({
          workspaceId: target.workspaceId,
          ...(target.repoId !== undefined && { repoId: target.repoId }),
        }),
        inputs.repositoryKeyOf(expectedRepositoryPath),
      ]);
      return resolved === expected;
    },
    // As repair's: the wire caller, with only the grant each write needs.
    workerInstruction: async (operation, params, context, grant) => {
      if (!CREATE_WORKER_INSTRUCTIONS.has(operation))
        throw new Error(`Worktree create dispatches no ${operation}.`);
      // The cancel's delete is `branch -D` only while the branch still
      // points at the commit its add made it at (`forceAtTip`, CAN-10710):
      // never a plain `force`, and not `merged`, which would also take a
      // branch replaced since the add.
      if (
        operation === 'worker.git.branch.delete' &&
        deletionKind(params) !== 'forceAtTip'
      )
        throw new Error(
          "Worktree create deletes a branch only at its add's commit.",
        );
      const { traceparent, tracestate } = context.metadata;
      return inputs.dispatch(operation, params, {
        caller: {
          ...context.caller,
          grants: context.caller.grants.filter((held) => held === grant),
        },
        metadata: {
          ...(traceparent !== undefined && { traceparent }),
          ...(tracestate !== undefined && { tracestate }),
        },
        ...(context.execution !== undefined && {
          execution: context.execution,
        }),
      });
    },
  };
  return {
    lifecycle,
    git: inputs.createGitHosts,
    normalizeWorkspaceConfig: repair.normalizeWorkspaceConfig,
    resolveReferenceRepoPath: repair.resolveReferenceRepoPath,
    readSandboxEnabled: () => readLocalSandboxEnabled(inputs.dataRoot),
    deleteBranchOnArchive: async () => {
      try {
        const read = await inputs.preferences()?.readTyped();
        if (read?.authority !== 'ok') return 'unknown';
        return read.preferences.deleteBranchOnArchive === true ? 'on' : 'off';
      } catch {
        return 'unknown';
      }
    },
    naming: {
      generateName: (taken) => generateUniqueWorktreeName(taken, prefix),
      isClaimableName: (name) => isClaimableWorktreeName(name, prefix),
      collectReservedNames: async (workspaceId, rows, probe, context) =>
        collectReservedWorktreeNames(
          workspaceId,
          await checkoutsRoot(inputs.dataRoot, workspaceId),
          rows,
          {
            dataRoot: inputs.dataRoot,
            // The module's probe (the desktop's repositories and branch
            // reservation), run over the daemon's Git reads.
            ...(probe !== undefined && {
              git: {
                ...probe,
                runGit: probeGitRunner(inputs.gitReads, context),
              },
            }),
          },
        ),
      // C1a divergence (D18): no claimed UUID is honored, so the daemon
      // names every worktree itself; name claims still work. The full
      // storage inventory check moves to core-runtime in C1a.2.
      isStorageClean: () => Promise.resolve(false),
    },
    checkoutPath: (workspaceId, manifest, displayName) =>
      worktreeCheckoutPathOf(
        inputs.dataRoot,
        workspaceId,
        manifest,
        displayName,
      ),
    // A new worktree's storage key is its ID (captureNewWorktreeKeys), so the
    // display name does not change the directory.
    metadataDir: (workspaceId, worktreeId) =>
      worktreeStorePath(
        'worktree-data',
        resolveWorktreeStoreRoots({
          dataRoot: inputs.dataRoot,
          workspaceId,
          chatRootKind: 'workspace',
        }),
        worktreeId,
      ),
  };
}

/**
 * A workspace's checkouts root, from its manifest. The root field is chosen
 * once and never rewritten, so this read agrees with the admission's.
 */
async function checkoutsRoot(
  dataRoot: string,
  workspaceId: string,
): Promise<string> {
  const raw = await readFile(
    join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
    'utf8',
  );
  const manifest = readWorkspaceManifest({ state: 'present', raw });
  if (manifest.authority !== 'ok')
    throw new Error('The workspace manifest is unreadable.');
  return worktreeCheckoutsRootOf(dataRoot, workspaceId, manifest.document);
}
