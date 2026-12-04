import { AsyncLocalStorage } from 'node:async_hooks';
import { relative, sep } from 'node:path';
import { types } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  capturedWorktreeIdForCheckoutName,
  worktreeCheckoutNameOfRow,
  worktreeIdOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import {
  createWorkerGitWorktreeWriteHandlers,
  WorkerGitScopeError,
  type WorkerGitWorktreeAddMode,
  type WorkerGitWorktreeScope,
  type WorkerGitWorktreeWritePort,
} from '@canopy/core-runtime/node/git';
import {
  WORKER_GIT_GRANTS,
  WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
  type CanopyCallerDescriptor,
  type WorkerGitCheckoutScope,
  type WorkerGitWorktreeAddParams,
} from '@canopy/protocol/canopy-core';
import {
  createWorktree,
  createWorktreeForExistingBranch,
  createWorktreeFromStartPoint,
  removeWorktree,
  pruneWorktrees,
} from '../lib/git';
import {
  getWorkspaceWorktreesRootDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from '../lib/paths';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import { resolveProjectReferenceRepoPath } from '../lib/project-reference-repo';
import { validateId } from '../lib/validation';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { activeLocalGitMutationDispatcher } from './worker-git-local-mutations-dispatch';

/** An add's options; a mode dispatches as revision 2 (CAN-4097 L5-1). */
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
  active: boolean;
}
const projections = new AsyncLocalStorage<Projection>();
function port(
  repoPath: string,
  worktreePath?: string,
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
    add: (branch, backgroundPriority, mode) =>
      addWorktree(repoPath, target(), branch, backgroundPriority, mode),
    remove: () => removeWorktree(repoPath, target()),
    prune: () => pruneWorktrees(repoPath),
  };
}
/** Each mode runs the `createWorktree*` helper worktree create runs for it. */
function addWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
  backgroundPriority: boolean | undefined,
  mode: WorkerGitWorktreeAddMode | undefined,
): Promise<string> {
  if (mode === undefined)
    return createWorktree(repoPath, worktreePath, branch, {
      backgroundPriority,
    });
  // As worktree create passes them: its priority options or none.
  const priority =
    backgroundPriority === undefined ? {} : { backgroundPriority };
  if (mode.kind === 'existingBranch')
    return createWorktreeForExistingBranch(repoPath, worktreePath, branch, {
      ...priority,
      ...(mode.namespace === undefined ? {} : { namespace: mode.namespace }),
    });
  return createWorktreeFromStartPoint(
    repoPath,
    worktreePath,
    branch,
    mode.startPoint,
    {
      ...priority,
      ...(mode.trackingRef === undefined
        ? {}
        : { trackingRef: mode.trackingRef }),
    },
  );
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
      // W5 additions/removals can precede record publication. Only the admitted
      // command's trusted projection bridges that gap; paths never cross the wire.
      // Its repository id names no path: worktree create admits a historical
      // member id outside the id charset, as its direct add did.
      const captured = projections.getStore();
      if (
        captured?.active &&
        scope.workspaceId === captured.scope.workspaceId &&
        scope.worktreeId === captured.scope.worktreeId &&
        scope.repoId === captured.scope.repoId
      )
        return port(captured.repoPath, captured.worktreePath);
      validate(() => {
        if (scope.repoId !== undefined && scope.repoId !== '__workspace_root__')
          validateId(scope.repoId, 'repoId');
      });
      const scopedWorktreeId = scope.worktreeId;
      if (
        operation === 'remove' &&
        scopedWorktreeId !== undefined &&
        !(
          await readWorkspaceWorktrees(scope.workspaceId, {
            persistRemovalCleanup: false,
          })
        ).some((row) => isSavedReferenceOfWorktreeRow(row, scopedWorktreeId))
      )
        throw new WorkerGitScopeError(
          'unsupported',
          'The worktree is not recorded.',
        );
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
      return port(repoPath, worktreePath);
    },
  });
}
/**
 * The worktree ID whose checkout directory is `checkoutName`: the captured
 * keys of a worktree being created or cleaned up, then the listed row named
 * by it. A checkout that names neither resolves to itself.
 */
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
/**
 * Runs one instruction under its trusted projection. A native Git error from
 * another realm is still the helper's own, so callers keep it.
 */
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
/** `worker.git.worktree.add`; a mode dispatches as revision 2. */
async function dispatchAdd(
  runtime: Pick<DesktopCanopyDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
  scope: WorkerGitCheckoutScope,
  branch: string,
  add: WorktreeAddOptions,
): Promise<string> {
  return (
    await runtime.instruction(
      'worker.git.worktree.add',
      {
        scope,
        branch,
        ...add,
        ...(add.startPoint === undefined &&
        add.trackingRef === undefined &&
        add.existingBranch === undefined
          ? {}
          : { revision: WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION }),
      },
      { caller: { ...caller, grants: [WORKER_GIT_GRANTS.worktreeWrite] } },
    )
  ).branch;
}

/** One checkout worktree create adds: its scope and the host's own paths. */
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
/**
 * Worktree create's `git worktree add` (CAN-4097 L5-2a), dispatched as core
 * with the paths create computed as its projection, so neither a config
 * re-read nor a path on the wire can change what Git runs in. An empty
 * tracking ref is no tracking ref, as the direct helpers took it.
 */
export function addCreatedWorktree(
  checkout: CreatedWorktreeCheckout,
  branch: string,
  options: {
    readonly mode?: WorkerGitWorktreeAddMode;
    readonly backgroundPriority?: boolean;
  } = {},
): Promise<string> {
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
  return runProjected(checkout, () =>
    dispatchAdd(
      activeLocalGitMutationDispatcher(),
      createCaller,
      checkout.scope,
      branch,
      add,
    ),
  );
}
export function sourceChangeGit(
  workspaceId: string,
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
): SourceChangeGit {
  const repositories = new Map<string, Scope>();
  // The checkout directory is named after the worktree's display name, not
  // its ID, so the first path segment is resolved to the worktree ID (the
  // row's UUID) the worker's scope carries.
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
  // Only this command's own calls hold the worktree grant (CAN-7197).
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
      return runProjected({ scope, repoPath, worktreePath }, () =>
        dispatchAdd(dispatcher, caller, scope, branch, add),
      );
    },
    removeWorktree: async (repoPath, worktreePath) => {
      const scope = await scopeFor(worktreePath);
      repositories.set(repoPath, {
        workspaceId,
        ...(scope.repoId === undefined ? {} : { repoId: scope.repoId }),
      });
      await runProjected({ scope, repoPath, worktreePath }, () =>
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
