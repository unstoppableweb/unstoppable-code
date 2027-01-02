import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { readLocalSandboxEnabled } from '@canopy/core-platform/local-sandbox/labs-choice';
import type {
  W5HostedWorktreeCreateModuleOptions,
  WorktreeCreateAddedCheckout,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-create-module';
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
import { isInternalWorktreeCreate } from './internal-worktree-create';
import { withWorktreeCreateAdd } from './mutation-fence';
import type { DaemonPreferenceDocument } from './preferences';
import type { HasLiveTerminals } from './terminals';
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

const CREATE_WORKER_INSTRUCTIONS: ReadonlySet<string> = new Set([
  'worker.git.worktree.add',
  'worker.git.branch.delete',
]);

function deletionKind(params: unknown): unknown {
  if (typeof params !== 'object' || params === null) return undefined;
  const deletion: unknown = Reflect.get(params, 'deletion');
  if (typeof deletion !== 'object' || deletion === null) return undefined;
  return Reflect.get(deletion, 'kind');
}

export function daemonWorktreeNamePrefix(mode: CanopyRuntimeMode): string {
  return mode === 'dev' ? 'dev-' : '';
}

function probeGitRunner(
  git: GitRepositoryReader,
  context: CanopyHandlerContext,
): (args: string[], cwd: string) => Promise<string> {
  return (args, cwd) => {
    if (args.join(' ') !== 'worktree list --porcelain')
      return Promise.reject(
        new Error('The worktree name probe runs only `git worktree list`.'),
      );
    return git.read({ kind: 'worktree-list' }, cwd, {
      signal: new AbortController().signal,
      environment: context.execution?.childEnvironment,
    });
  };
}

export type DaemonWorktreeCreateReach = Omit<
  W5HostedWorktreeCreateModuleOptions,
  'host' | 'getReceiptStore' | 'pathFlavor' | 'guard'
>;

interface DaemonWorktreeCreateInputs extends DaemonWorktreeRepairInputs {
  readonly createGitHosts: DaemonWorktreeCreateReach['git'];
  readonly dispatch: (
    operation: string,
    params: unknown,
    context: Pick<CanopyHandlerContext, 'caller' | 'metadata' | 'execution'>,
  ) => Promise<unknown>;
  readonly writes: GitRepositoryWritePort;
  readonly holdRepository: (
    repositoryPath: string,
    signal: AbortSignal,
  ) => Promise<() => void>;
  readonly preferences: () => DaemonPreferenceDocument | undefined;
  readonly repositoryKey: (scope: {
    readonly workspaceId: string;
    readonly repoId?: string;
  }) => Promise<string>;
  readonly repositoryKeyOf: (repositoryPath: string) => Promise<string>;
  readonly runtimeMode: CanopyRuntimeMode;
  readonly gitReads: GitRepositoryReader;
  readonly hasLiveTerminals: HasLiveTerminals;
  readonly holdsChats: (scope: {
    projectId: string;
    worktreeId: string;
  }) => Promise<boolean>;
  readonly deferredSetup?: DaemonWorktreeCreateReach['deferredSetup'];
}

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
  const isCheckoutUnused = async (
    {
      target: { workspaceId, worktreeId },
      checkoutPath,
      commit,
    }: WorktreeCreateAddedCheckout,
    environment: Parameters<GitRepositoryWritePort['run']>[2],
  ): Promise<boolean> => {
    const scope = { projectId: workspaceId, worktreeId };
    if (
      (await inputs.hasLiveTerminals(scope)) ||
      (await inputs.holdsChats(scope))
    )
      return false;
    if (!(await pathPresent(checkoutPath))) return true;
    const { exitCode, stdout } = await inputs.writes.run(
      { kind: 'session-state' },
      checkoutPath,
      environment,
    );
    const lines = stdout.split('\n');
    return (
      exitCode === 0 &&
      lines.every((line) => !line || line.startsWith('# ')) &&
      !lines.includes('# branch.head (detached)') &&
      (commit === undefined || lines.includes(`# branch.oid ${commit}`))
    );
  };
  const lifecycle: DaemonWorktreeCreateReach['lifecycle'] = {
    removeAddedCheckout: async (added, context, force = true) => {
      const environment = context.execution?.childEnvironment;
      const release = await inputs.holdRepository(
        added.repositoryPath,
        AbortSignal.timeout(GIT_WRITE_WAIT_CEILING_MS),
      );
      try {
        if (!force && !(await isCheckoutUnused(added, environment)))
          throw new Error(
            `The new worktree was kept at ${added.checkoutPath}, because someone may be using it.`,
          );
        const removed = await inputs.writes
          .run(
            {
              kind: 'worktree-remove',
              path: added.checkoutPath,
              ...(!force && { force: false as const }),
            },
            added.repositoryPath,
            environment,
          )
          .then(
            (output) => output.exitCode === 0,
            () => false,
          );
        if (!removed && !force)
          throw new Error(
            `The new worktree was kept at ${added.checkoutPath}, because Git did not remove it.`,
          );
        if (!removed) {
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
      if (await pathPresent(added.checkoutPath))
        throw new Error('The added checkout is still on disk.');
    },
    dataRoot: repair.lifecycle.dataRoot,
    workerQuery: repair.lifecycle.workerQuery,
    addBranchFacts: (target, branch, context) =>
      withWorktreeCreateAdd(() =>
        repair.lifecycle.addBranchFacts(target, branch, context),
      ),
    locate: repair.lifecycle.locate,
    makeDirectory: repair.lifecycle.makeDirectory,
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
    workerInstruction: async (operation, params, context, grant) => {
      if (!CREATE_WORKER_INSTRUCTIONS.has(operation))
        throw new Error(`Worktree create dispatches no ${operation}.`);
      if (
        operation === 'worker.git.branch.delete' &&
        deletionKind(params) !== 'forceAtTip'
      )
        throw new Error(
          "Worktree create deletes a branch only at its add's commit.",
        );
      const { traceparent, tracestate } = context.metadata;
      const dispatch = (): Promise<unknown> =>
        inputs.dispatch(operation, params, {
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
      return operation === 'worker.git.worktree.add'
        ? withWorktreeCreateAdd(dispatch)
        : dispatch();
    },
  };
  return {
    lifecycle,
    undoesFailure: ({ caller }) => isInternalWorktreeCreate(caller),
    ...(inputs.deferredSetup !== undefined && {
      deferredSetup: inputs.deferredSetup,
    }),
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
            ...(probe !== undefined && {
              git: {
                ...probe,
                runGit: probeGitRunner(inputs.gitReads, context),
              },
            }),
          },
        ),
      isStorageClean: () => Promise.resolve(false),
    },
    checkoutPath: (workspaceId, manifest, displayName) =>
      worktreeCheckoutPathOf(
        inputs.dataRoot,
        workspaceId,
        manifest,
        displayName,
      ),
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
