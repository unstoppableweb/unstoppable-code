import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { ExecutionOptions } from '@canopy/execution-engine/node/pipelines/executor/types';
import type {
  PipelineDaemonRoute,
  PipelineDaemonRouteGateway,
} from './daemon-pipeline-route';

export const PIPELINE_DAEMON_UNAVAILABLE_CODE =
  'worker.pipeline.daemonUnavailable';

export function pipelineRunTarget(
  options: Pick<
    ExecutionOptions,
    'scope' | 'target' | 'projectId' | 'worktreeId'
  >,
): {
  readonly workspaceId: string | undefined;
  readonly worktreeId: string | undefined;
} {
  const { scope, target, projectId, worktreeId } = options;
  if (
    scope !== 'worktree' ||
    target?.scope !== 'worktree' ||
    (projectId ?? target.workspace_id) !== target.workspace_id ||
    (worktreeId ?? target.worktree_id) !== target.worktree_id
  )
    return { workspaceId: projectId, worktreeId };
  return { workspaceId: target.workspace_id, worktreeId: target.worktree_id };
}

export async function resolvePipelineDaemonRoute(): Promise<PipelineDaemonRouteGateway> {
  const registered = await getDaemonDomainRoute<PipelineDaemonRoute>(
    DAEMON_DOMAIN_IDS.pipelines,
  )?.load();
  return registered ?? (await import('./daemon-pipeline-route'));
}
