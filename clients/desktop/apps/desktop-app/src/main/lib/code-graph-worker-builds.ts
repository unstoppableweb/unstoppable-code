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

type SidebarSnapshot = Awaited<ReturnType<typeof readAllSidebarItems>>;

async function resolveScope(
  workspaceId: string,
  worktreeId: string | null,
): Promise<SidebarSnapshot> {
  let target: { projectId: string; worktreeId: string | null };
  try {
    validateId(workspaceId, 'project id');
    if (worktreeId !== null) validateId(worktreeId, 'worktree id');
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
