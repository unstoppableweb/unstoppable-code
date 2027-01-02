import { realpath } from 'node:fs/promises';
import type { PipelineHostLaunch } from '@canopy/core-runtime/node/pipeline/host';
import type { ExecutionState } from '../../../types/pipeline';
import { isPathInside } from '../../lib/path-safety';
import { resolveReplayLocation } from '../executor/replay-location';
import { resolveVerifiedWorktree } from './runtime';

function savedPathsOf(state: ExecutionState): string[] {
  const { target, event_data: event, pipeline_assets: assets } = state;
  return [
    state.cwd,
    state.repo_path,
    state.execution_checkout_root,
    state.pipeline_file_dir,
    state.global_workspace_dir,
    target && target.scope !== 'global' ? target.path : undefined,
    event?.plan_ready?.plan_path,
    event?.task_ready?.plan_path,
    event?.task_ready?.task_path,
    assets?.pipeline_data_dir,
    assets?.assets_dir,
    ...Object.values(assets?.asset_paths ?? {}),
  ].filter((value) => typeof value === 'string');
}

export interface SavedRunPlace {
  readonly params: Pick<
    PipelineHostLaunch['params'],
    'runScope' | 'workspaceId' | 'worktreeId'
  >;
  readonly launch: Pick<PipelineHostLaunch['launch'], 'cwd'>;
  readonly savedRoots?: readonly string[];
  readonly startsOver?: boolean;
}

export async function savedRunStaysInside(
  saved: ExecutionState,
  {
    params: { runScope, workspaceId, worktreeId },
    launch,
    savedRoots: roots,
    startsOver,
  }: SavedRunPlace,
): Promise<boolean> {
  if (!roots?.length) return false;
  const worktree =
    runScope === 'worktree' && workspaceId !== null && worktreeId !== null
      ? { workspaceId, worktreeId, path: launch.cwd }
      : undefined;
  try {
    const located = await resolveReplayLocation(saved, {
      resolvePipelineTarget: (request) =>
        resolveVerifiedWorktree(worktree, request),
    });
    const paths = new Set(savedPathsOf(located));
    if (startsOver && located.shared_pipeline_source)
      paths.add(located.shared_pipeline_source.cachedPipelinePath);
    for (const value of paths) {
      const real = await realpath(value);
      if (!roots.some((root) => isPathInside(root, real))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
