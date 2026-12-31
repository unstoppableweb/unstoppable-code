import { randomUUID } from 'node:crypto';
import {
  codeGraphBuildCanceledError,
  codeGraphBuildFailedError,
} from '@canopy/core-runtime/node/code-graph';
import {
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerCodeGraphBuildResult,
} from '@canopy/protocol/canopy-core';
import {
  getActiveDesktopRuntimeIfAccepting,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { withDaemonCodeGraphRoute } from './daemon-code-graph-route-context';
import {
  noteDaemonCodeGraphBuildExcluded,
  noteDaemonCodeGraphBuildSettled,
  selectDaemonCodeGraphForMainExclusion,
} from './daemon-code-graph-route';

const CODE_GRAPH_BUILDS_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-code-graph-builds',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_CODE_GRAPH_GRANTS.write],
};

export type CodeGraphBuildDispatcher = Pick<
  DesktopCanopyDispatcher,
  'instruction'
>;

export type CodeGraphBuildVia = (
  dispatcher: CodeGraphBuildDispatcher,
) => CodeGraphBuildDispatcher;

export type WorktreeCodeGraphBuild = Extract<
  WorkerCodeGraphBuildResult,
  { kind: 'worktree' }
>;

export async function buildWorktreeCodeGraphForAgent(
  scope: {
    projectId: string;
    worktreeId: string;
  },
  options: { via: CodeGraphBuildVia },
): Promise<WorktreeCodeGraphBuild> {
  const active: CodeGraphBuildDispatcher | null =
    getActiveDesktopRuntimeIfAccepting();
  if (active === null) throw codeGraphBuildCanceledError();
  const dispatcher = options.via(active);
  const exclusion = selectDaemonCodeGraphForMainExclusion(scope.projectId);
  if (exclusion !== null) noteDaemonCodeGraphBuildExcluded(exclusion);
  const { value: result } = await withDaemonCodeGraphRoute(
    exclusion === null,
    () =>
      dispatcher.instruction(
        'worker.codeGraph.build',
        {
          graphScope: {
            kind: 'worktree',
            workspaceId: scope.projectId,
            worktreeId: scope.worktreeId,
            mode: 'verified',
            requestedBy: 'agent',
          },
        },
        {
          caller: CODE_GRAPH_BUILDS_CALLER,
          metadata: { idempotencyKey: randomUUID() },
        },
      ),
    noteDaemonCodeGraphBuildSettled,
  );
  if (result.kind !== 'worktree')
    throw codeGraphBuildFailedError('malformed_response');
  return result;
}

export async function repairWorkspaceBaseCodeGraphSummary(scope: {
  workspaceId: string;
  repoId: string;
}): Promise<void> {
  const dispatcher = getActiveDesktopRuntimeIfAccepting();
  if (dispatcher === null) return;
  await dispatcher.instruction(
    'worker.codeGraph.build',
    {
      graphScope: {
        kind: 'workspace_base',
        workspaceId: scope.workspaceId,
        background: { trigger: 'summary-repair', repoId: scope.repoId },
      },
    },
    {
      caller: CODE_GRAPH_BUILDS_CALLER,
      metadata: { idempotencyKey: randomUUID() },
    },
  );
}
