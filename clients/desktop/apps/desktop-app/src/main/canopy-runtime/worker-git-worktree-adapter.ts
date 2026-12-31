import { AsyncLocalStorage } from 'node:async_hooks';
import { relative, sep } from 'node:path';
import { types } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  capturedWorktreeIdForCheckoutName,
  worktreeCheckoutNameOfRow,
  worktreeIdOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  createWorkerGitWorktreeWriteHandlers,
  isRecordedId,
  WorkerGitScopeError,
  type WorkerGitWorktreeAddMode,
  type WorkerGitWorktreeAdded,
  type WorkerGitWorktreeScope,
  type WorkerGitWorktreeWritePort,
} from '@canopy/core-runtime/node/git';
import {
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerGitCheckoutScope,
  type WorkerGitWorktreeAddParams,
  type WorkerGitWorktreeAddResult,
} from '@canopy/protocol/canopy-core';
import {
  createWorktree,
  createWorktreeForExistingBranch,
  createWorktreeFromStartPoint,
} from '../lib/git';
import {
  getWorkspaceWorktreesRootDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from '../lib/paths';
import {
  readWorkspaceConfig,
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import { resolveProjectReferenceRepoPath } from '../lib/project-reference-repo';
import { hasGitAttributeSources } from '../lib/git-attribute-source-scope';
import { validateId } from '../lib/validation';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { activeLocalGitMutationDispatcher } from './worker-git-local-mutations-dispatch';
import {
  sendWorktreeRemove,
  sendWorktreePrune,
} from './daemon-git-provisioning-route';
import { routeWorktreeCreateAdd } from './worktree-create-add-route';

type WorktreeAddOptions = Pick<
  WorkerGitWorktreeAddParams,
  'backgroundPriority' | 'startPoint' | 'trackingRef' | 'existingBranch'
>;
export interface SourceChangeGit {
  createWorktree(
    this: void,
    repoPath: string,
    worktreePath: string,
    branch: string,
    add?: WorktreeAddOptions,
  ): Promise<string>;
  removeWorktree(
    this: void,
    repoPath: string,
    worktreePath: string,
  ): Promise<void>;
  bestEffortPruneWorktrees(this: void, repoPath: string, context: string): void;
}
type Scope = WorkerGitWorktreeScope;
interface Projection {
  scope: Scope;
  repoPath: string;
  worktreePath?: string;
  rollbackCreated?: boolean;
  active: boolean;
}
const projections = new AsyncLocalStorage<Projection>();
function checkoutNameOf(
  workspaceId: string,
  worktreePath: string | undefined,
): string | undefined {
  if (worktreePath === undefined) return undefined;
  const inside = relative(
    getWorkspaceWorktreesRootDir(workspaceId),
    worktreePath,
  );
  const [name] = inside.split(sep);
  return name && name !== '..' && !inside.startsWith(`..${sep}`)
    ? name
    : undefined;
}
function port(
  scope: Scope,
  repoPath: string,
  worktreePath?: string,
  checkoutName?: string,
  { rollbackCreated }: Pick<Projection, 'rollbackCreated'> = {},
): WorkerGitWorktreeWritePort {
  const target = (): string => {
    if (!worktreePath)
      throw new WorkerGitScopeError(
        'unsupported',
        'A worktree target is required.',
      );
    return worktreePath;
  };
  return {
    ...(checkoutName !== undefined && { checkoutName }),
    add: (branch, backgroundPriority, mode) =>
      addWorktree(repoPath, target(), branch, backgroundPriority, mode),
    remove: () => {
      if (!scope.worktreeId || !checkoutName)
        throw new WorkerGitScopeError(
          'unsupported',
          'A worktree target is required.',
        );
      return sendWorktreeRemove(
        { ...scope, worktreeId: scope.worktreeId },
        repoPath,
        checkoutName,
        { rollbackCreated },
      );
    },
    prune: () => sendWorktreePrune(scope, repoPath),
  };
}
async function addWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
  backgroundPriority: boolean | undefined,
  mode: WorkerGitWorktreeAddMode | undefined,
): Promise<WorkerGitWorktreeAdded> {
  let made = false;
  let commit: string | undefined;
  const onAdded = (added: WorkerGitWorktreeAdded): void => {
    made = added.created;
    commit = added.created ? added.commit : undefined;
  };
  const answer = (added: string): WorkerGitWorktreeAdded => ({
    branch: added,
    created: made,
    ...(commit !== undefined && { commit }),
  });
  if (mode === undefined)
    return answer(
      await createWorktree(repoPath, worktreePath, branch, {
        backgroundPriority,
        onAdded,
      }),
    );
  const priority =
    backgroundPriority === undefined ? {} : { backgroundPriority };
  if (mode.kind === 'existingBranch')
    return answer(
      await createWorktreeForExistingBranch(repoPath, worktreePath, branch, {
        ...priority,
        ...(mode.namespace === undefined ? {} : { namespace: mode.namespace }),
        onAdded,
      }),
    );
  const added = await createWorktreeFromStartPoint(
    repoPath,
    worktreePath,
    branch,
    mode.startPoint,
    {
      ...priority,
      ...(mode.trackingRef === undefined
        ? {}
        : { trackingRef: mode.trackingRef }),
      onAdded,
    },
  );
  made = true;
  return answer(added);
}
export function createDesktopWorktreeGitAdapter(): ReturnType<
  typeof createWorkerGitWorktreeWriteHandlers
> {
  return createWorkerGitWorktreeWriteHandlers({
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    servesAddRevision: true,
    resolve: async (scope, _context, operation) => {
      const validate = (check: () => void): void => {
        try {
          check();
        } catch (error) {
          throw new WorkerGitScopeError(
            'invalid',
            'The worktree scope identifiers are invalid.',
            error,
          );
        }
      };
      validate(() => {
        validateId(scope.workspaceId, 'workspaceId');
        if (scope.worktreeId !== undefined)
          validateId(scope.worktreeId, 'worktreeId');
      });
      const captured = projections.getStore();
      if (
        captured?.active &&
        scope.workspaceId === captured.scope.workspaceId &&
        scope.worktreeId === captured.scope.worktreeId &&
        scope.repoId === captured.scope.repoId
      )
        return port(
          scope,
          captured.repoPath,
          captured.worktreePath,
          checkoutNameOf(scope.workspaceId, captured.worktreePath),
          { rollbackCreated: captured.rollbackCreated },
        );
      if (operation !== 'add')
        throw new WorkerGitScopeError(
          'unsupported',
          'Cleanup requires an admitted source change.',
        );
      validate(() => {
        if (scope.repoId !== undefined && scope.repoId !== '__workspace_root__')
          validateId(scope.repoId, 'repoId');
      });
      const config = await readWorkspaceConfig(scope.workspaceId);
      const member =
        scope.repoId !== undefined && scope.repoId !== '__workspace_root__';
      const configured = member
        ? config.repos.find((repo) => repo.id === scope.repoId)?.repoPath
        : config.type === 'single-repo'
          ? config.repoPath
          : config.sourceRepoPath;
      if (!configured)
        throw new WorkerGitScopeError(
          'unsupported',
          'The repository is not recorded.',
        );
      const repoPath = member
        ? configured
        : await resolveProjectReferenceRepoPath(configured);
      const worktreePath =
        scope.worktreeId === undefined
          ? undefined
          : member
            ? getWorkspaceWorktreeRepoDir(
                scope.workspaceId,
                scope.worktreeId,
                scope.repoId ?? '',
              )
            : getWorkspaceWorktreeRootRepoDir(
                scope.workspaceId,
                scope.worktreeId,
              );
      return port(
        scope,
        repoPath,
        worktreePath,
        checkoutNameOf(scope.workspaceId, worktreePath),
      );
    },
  });
}
async function worktreeIdForCheckoutName(
  workspaceId: string,
  checkoutName: string,
): Promise<string> {
  const capturedId = capturedWorktreeIdForCheckoutName(
    workspaceId,
    checkoutName,
  );
  if (capturedId !== undefined) return capturedId;
  const rows = (
    await readWorkspaceWorktrees(workspaceId, { persistRemovalCleanup: false })
  ).filter((row) => worktreeCheckoutNameOfRow(row) === checkoutName);
  const [row] = rows;
  return rows.length === 1 && row ? worktreeIdOfRow(row) : checkoutName;
}
async function runProjected<T>(
  projection: Omit<Projection, 'active'>,
  instruction: () => Promise<T>,
): Promise<T> {
  const captured = { ...projection, active: true };
  try {
    return await projections.run(captured, instruction);
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      (error.runtimeCause instanceof Error ||
        types.isNativeError(error.runtimeCause))
    )
      throw error.runtimeCause;
    throw error;
  } finally {
    captured.active = false;
  }
}
function addParams(
  scope: WorkerGitCheckoutScope,
  branch: string,
  add: WorktreeAddOptions,
): WorkerGitWorktreeAddParams {
  return {
    scope,
    branch,
    ...add,
    ...(add.startPoint === undefined &&
    add.trackingRef === undefined &&
    add.existingBranch === undefined
      ? {}
      : { revision: 2 }),
  };
}
function createAddParams(
  checkout: CreatedWorktreeCheckout,
  branch: string,
  add: WorktreeAddOptions,
  routed: boolean,
): WorkerGitWorktreeAddParams {
  const expectedCheckoutName = routed
    ? checkoutNameOf(checkout.scope.workspaceId, checkout.worktreePath)
    : undefined;
  return {
    ...addParams(checkout.scope, branch, add),
    revision: 5,
    ...(expectedCheckoutName !== undefined && { expectedCheckoutName }),
  };
}
async function daemonResolvesScope(
  scope: WorkerGitCheckoutScope,
): Promise<boolean> {
  if (
    scope.repoId !== undefined &&
    scope.repoId !== '__workspace_root__' &&
    !isRecordedId(scope.repoId)
  )
    return false;
  try {
    const { authority, config } = await readWorkspaceConfigDetailed(
      scope.workspaceId,
    );
    return (
      authority === 'ok' && config.repos.every((repo) => isRecordedId(repo.id))
    );
  } catch {
    return false;
  }
}
function dispatchAdd(
  runtime: Pick<DesktopCanopyDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
  params: WorkerGitWorktreeAddParams,
): Promise<WorkerGitWorktreeAddResult> {
  return runtime.instruction('worker.git.worktree.add', params, {
    caller: { ...caller, grants: [WORKER_GIT_GRANTS.worktreeWrite] },
  });
}

export interface CreatedWorktreeCheckout {
  readonly scope: WorkerGitCheckoutScope;
  readonly repoPath: string;
  readonly worktreePath: string;
}
const createCaller: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'desktop-core-git',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_GIT_GRANTS.worktreeWrite],
};
export function addCreatedWorktree(
  checkout: CreatedWorktreeCheckout,
  branch: string,
  options: {
    readonly mode?: WorkerGitWorktreeAddMode;
    readonly backgroundPriority?: boolean;
  } = {},
): Promise<WorkerGitWorktreeAddResult> {
  const { mode, backgroundPriority } = options;
  const add: WorktreeAddOptions = {
    ...(backgroundPriority === undefined ? {} : { backgroundPriority }),
    ...(mode === undefined
      ? {}
      : mode.kind === 'existingBranch'
        ? {
            existingBranch:
              mode.namespace === undefined ? {} : { namespace: mode.namespace },
          }
        : {
            startPoint: mode.startPoint,
            ...(mode.trackingRef ? { trackingRef: mode.trackingRef } : {}),
          }),
  };
  const direct = (): Promise<WorkerGitWorktreeAddResult> =>
    dispatchAdd(
      activeLocalGitMutationDispatcher(),
      createCaller,
      createAddParams(checkout, branch, add, false),
    );
  return runProjected(checkout, async () =>
    !hasGitAttributeSources() && (await daemonResolvesScope(checkout.scope))
      ? routeWorktreeCreateAdd(
          createCaller,
          createAddParams(checkout, branch, add, true),
          direct,
        )
      : direct(),
  );
}
export function sourceChangeGit(
  workspaceId: string,
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
): SourceChangeGit {
  const repositories = new Map<string, Scope>();
  const created = new Map<
    string,
    { scope: WorkerGitCheckoutScope; repoPath: string }
  >();
  const scopeFor = async (path: string): Promise<WorkerGitCheckoutScope> => {
    const parts = relative(
      getWorkspaceWorktreesRootDir(workspaceId),
      path,
    ).split(sep);
    const [checkoutName, repos, repoId] = parts;
    if (
      !checkoutName ||
      !(
        parts.length === 1 ||
        (parts.length === 3 && repos === 'repos' && repoId)
      )
    )
      throw new WorkerGitScopeError(
        'invalid',
        'The worktree target is outside this workspace.',
      );
    validateId(checkoutName, 'worktreeId');
    if (repoId !== undefined) validateId(repoId, 'repoId');
    const worktreeId = await worktreeIdForCheckoutName(
      workspaceId,
      checkoutName,
    );
    return {
      workspaceId,
      worktreeId,
      ...(repoId === undefined ? {} : { repoId }),
    };
  };
  const options = {
    caller: { ...caller, grants: [WORKER_GIT_GRANTS.worktreeWrite] },
  };
  return {
    createWorktree: async (repoPath, worktreePath, branch, add = {}) => {
      const scope = await scopeFor(worktreePath);
      repositories.set(repoPath, {
        workspaceId,
        ...(scope.repoId === undefined ? {} : { repoId: scope.repoId }),
      });
      const branchName = await runProjected(
        { scope, repoPath, worktreePath },
        async () =>
          (await dispatchAdd(dispatcher, caller, addParams(scope, branch, add)))
            .branch,
      );
      created.set(worktreePath, { scope, repoPath });
      return branchName;
    },
    removeWorktree: async (repoPath, worktreePath) => {
      const added = created.get(worktreePath);
      const rollbackCreated = added?.repoPath === repoPath;
      const scope = rollbackCreated
        ? added.scope
        : await scopeFor(worktreePath);
      created.delete(worktreePath);
      repositories.set(repoPath, {
        workspaceId,
        ...(scope.repoId === undefined ? {} : { repoId: scope.repoId }),
      });
      await runProjected(
        { scope, repoPath, worktreePath, rollbackCreated },
        () =>
          dispatcher.instruction(
            'worker.git.worktree.remove',
            { scope },
            options,
          ),
      );
    },
    bestEffortPruneWorktrees: (repoPath, context) => {
      const prune = async (): Promise<void> => {
        const scope = repositories.get(repoPath);
        if (!scope)
          throw new WorkerGitScopeError(
            'unsupported',
            'The cleanup repository was not admitted.',
          );
        await runProjected({ scope, repoPath }, () =>
          dispatcher.instruction(
            'worker.git.worktree.prune',
            { scope },
            options,
          ),
        );
      };
      void prune().catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`[git] pruneWorktrees fallback failed (${context})`, {
          error,
          repoPath,
        });
      });
    },
  };
}
