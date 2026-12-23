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
  rollbackCreated?: boolean;
  active: boolean;
}
const projections = new AsyncLocalStorage<Projection>();
/**
 * The checkout folder name `worktreePath` has under the workspace's worktrees
 * folder (CAN-9221), or undefined when it lies outside it.
 */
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
/**
 * Each mode runs the `createWorktree*` helper worktree create runs for it,
 * and says whether the add made its branch (CAN-10536 revision 4) and, for
 * a made one, the commit it made it at (CAN-10710 revision 5).
 */
async function addWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
  backgroundPriority: boolean | undefined,
  mode: WorkerGitWorktreeAddMode | undefined,
): Promise<WorkerGitWorktreeAdded> {
  // A helper that never tells (a test double) made nothing this add knows of.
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
  // As worktree create passes them: its priority options or none.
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
  // `worktree add -b`: Git refuses a branch that exists, so the add made it.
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
      // W5 additions/removals can precede record publication. Only the admitted
      // command's trusted projection bridges that gap; only the peer forwards host execution data.
      // Its repository id names no path: worktree create admits a historical
      // member id outside the id charset, as its direct add did.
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
/** `worker.git.worktree.add`'s params; a mode is revision 2. */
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
/**
 * Worktree create's add params: revision 5, so a made branch comes back
 * with the commit the add made it at and a cancel deletes the branch only
 * while it still points there (CAN-10710). The routed add also carries the
 * checkout name create computed, which the daemon checks against its own
 * records (CAN-9221). A daemon that doesn't serve revision 5 is sent the
 * lowest revision these fields need, and answers no commit.
 */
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
/**
 * Whether the daemon's record reader resolves this create's workspace: its
 * manifest reads as present, and the add's member id and every recorded
 * member id pass its id rule. A workspace with a legacy member id, or a
 * manifest that is absent or cannot be read (which reads as no members, not
 * as an error), keeps the in-process add (CAN-9221 compatibility debt).
 */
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
/** `worker.git.worktree.add`, answered whole. */
function dispatchAdd(
  runtime: Pick<DesktopCanopyDispatcher, 'instruction'>,
  caller: CanopyCallerDescriptor,
  params: WorkerGitWorktreeAddParams,
): Promise<WorkerGitWorktreeAddResult> {
  return runtime.instruction('worker.git.worktree.add', params, {
    caller: { ...caller, grants: [WORKER_GIT_GRANTS.worktreeWrite] },
  });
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
 * tracking ref is no tracking ref, as the direct helpers took it. Answers
 * the branch and, for a branch the add made, the commit it made it at
 * (CAN-10710).
 */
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
  // CAN-9221: on the daemon when the route selects it and the daemon resolves
  // the workspace's records, otherwise in process. An archive restore's add
  // stays in process: its attribute-source scope never reaches the daemon.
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
      const branchName = await runProjected(
        { scope, repoPath, worktreePath },
        async () =>
          (await dispatchAdd(dispatcher, caller, addParams(scope, branch, add)))
            .branch,
      );
      // A failed list append can unwind after the captured keys have expired.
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
