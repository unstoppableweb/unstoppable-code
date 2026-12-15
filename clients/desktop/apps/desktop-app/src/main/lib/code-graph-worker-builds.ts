import { CodeGraphPreparingGenerations } from '@canopy/code-graph/host/worktree-build-service';
import {
  codeGraphBuildFailedError,
  codeGraphBuildRefusal,
  codeGraphScopeNotFoundError,
  codeGraphUnavailableError,
  codeGraphWorktreeBuildResult,
  codeGraphWorktreeGenerationStart,
} from '@canopy/core-runtime/node/code-graph';
import type {
  WorkerCodeGraphBuildParams,
  WorkerCodeGraphBuildResult,
} from '@canopy/protocol/canopy-core';
import { CODE_GRAPH_UNAVAILABLE_MESSAGE } from './code-graph-availability';
import { runWorktreeCodeGraphBuild } from './code-graph-build-service';
import {
  resolveRegisteredChatWorktree,
  resolveWorktreeCwd,
} from './resolve-worktree';
import { readAllSidebarItems } from './sidebar-items';
import { validateId } from './validation';

/*
 * `worker.codeGraph.build` on Electron main (CAN-4149): a worktree build
 * through the build service; workspace base graphs build in core-daemon only
 * (CAN-9905). It runs through the build
 * scheduler's queue; failures become the operation's typed refusals. A
 * background worktree build (CAN-5617) keeps the scheduler's trigger and
 * observed fingerprint, so it is queued exactly as it was when the scheduler
 * called the build service itself.
 */

type SidebarSnapshot = Awaited<ReturnType<typeof readAllSidebarItems>>;

/**
 * Refuses an invalid ID, or a workspace or worktree the host does not record,
 * before any build work, as the build channels do before they dispatch.
 */
async function resolveScope(
  workspaceId: string,
  worktreeId: string | null,
): Promise<SidebarSnapshot> {
  let target: { projectId: string; worktreeId: string | null };
  try {
    validateId(workspaceId, 'project id');
    if (worktreeId !== null) validateId(worktreeId, 'worktree id');
    // Plan-explore and code-review chats build under their own chat scope,
    // which borrows a real worktree through a registry; the sidebar records
    // the borrowed worktree. An unregistered chat scope throws.
    target =
      worktreeId === null
        ? { projectId: workspaceId, worktreeId: null }
        : resolveRegisteredChatWorktree(workspaceId, worktreeId);
  } catch {
    throw codeGraphScopeNotFoundError();
  }
  const snapshot = await readAllSidebarItems();
  const item = snapshot.items.find(
    (candidate) => candidate.id === target.projectId,
  );
  if (
    item === undefined ||
    item.type === 'cowork' ||
    (target.worktreeId !== null &&
      !item.worktrees.some((worktree) => worktree.uuid === target.worktreeId))
  ) {
    throw codeGraphScopeNotFoundError();
  }
  return snapshot;
}

const preparing = new CodeGraphPreparingGenerations();

/**
 * Stops the worktree's `worker.codeGraph.build` generations, including one
 * still resolving its scope or preparing seeds, so none queues a build
 * afterwards. Returns how many had not queued their build yet.
 */
export function abortPreparingCodeGraphBuilds(
  workspaceId: string,
  worktreeId: string,
): number {
  return preparing.abort(workspaceId, worktreeId);
}

function buildWorktree(
  scope: Extract<
    WorkerCodeGraphBuildParams['graphScope'],
    { kind: 'worktree' }
  >,
): Promise<WorkerCodeGraphBuildResult> {
  // Registered before anything else, so a cancel never misses it.
  return preparing.run(
    scope.workspaceId,
    scope.worktreeId,
    async (signal, queued) => {
      await resolveScope(scope.workspaceId, scope.worktreeId);
      let response: Awaited<ReturnType<typeof runWorktreeCodeGraphBuild>>;
      try {
        response = await runWorktreeCodeGraphBuild({
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          ...codeGraphWorktreeGenerationStart(scope),
          signal,
          onQueued: queued,
        });
      } catch (error) {
        throw codeGraphBuildRefusal(error);
      }
      // The host's message stays here; the generation's local diagnostic
      // records its class and errno.
      if (!response.ok) {
        throw response.message === CODE_GRAPH_UNAVAILABLE_MESSAGE
          ? codeGraphUnavailableError()
          : codeGraphBuildFailedError('build_error');
      }
      return codeGraphWorktreeBuildResult(
        response.result,
        worktreeRoot(scope.workspaceId, scope.worktreeId),
      );
    },
  );
}

function worktreeRoot(workspaceId: string, worktreeId: string): string | null {
  try {
    return resolveWorktreeCwd(workspaceId, worktreeId);
  } catch {
    return null;
  }
}

export function buildCodeGraph(
  graphScope: WorkerCodeGraphBuildParams['graphScope'],
): Promise<WorkerCodeGraphBuildResult> {
  return graphScope.kind === 'worktree'
    ? buildWorktree(graphScope)
    : Promise.reject(codeGraphUnavailableError());
}
