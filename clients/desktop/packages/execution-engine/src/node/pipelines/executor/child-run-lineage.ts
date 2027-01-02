import { isDeepStrictEqual } from 'node:util';
import type {
  ChildPipelineAuthorization,
  ExecutionState,
} from '@canopy/execution-engine/types/pipeline';
import { loadExecutionState } from './execution-state';
import { MAX_NESTED_STEP_DEPTH } from './nesting-limit';

export interface ChildRunLineage {
  readonly depth: number;
  readonly ancestorIds: readonly string[];
}

export async function childRunLineage(
  child: ExecutionState,
  executionsDir: string,
): Promise<ChildRunLineage | null> {
  const { nesting_depth: depth } = child;
  if (
    depth === undefined ||
    depth >= MAX_NESTED_STEP_DEPTH ||
    (child.target?.scope ?? child.scope) === 'global'
  )
    return null;
  const ancestorIds: string[] = [];
  let below = depth;
  let parentId = child.parent_execution_id;
  while (parentId !== undefined) {
    if (parentId === child.id || ancestorIds.includes(parentId)) return null;
    const parent = await loadExecutionState(parentId, executionsDir).catch(
      () => null,
    );
    if (
      !parent ||
      parent.status === 'running' ||
      parent.status === 'pending' ||
      parent.execution_context !== child.execution_context ||
      parent.project_id !== child.project_id ||
      parent.worktree_id !== child.worktree_id ||
      parent.pipeline_package_snapshot !== undefined
    )
      return null;
    const parentDepth =
      parent.parent_execution_id === undefined ? 0 : parent.nesting_depth;
    if (parentDepth === undefined || parentDepth >= below) return null;
    ancestorIds.push(parentId);
    below = parentDepth;
    parentId = parent.parent_execution_id;
  }
  return ancestorIds.length > 0 ? { depth, ancestorIds } : null;
}

export function keepsSavedChildGrants(
  child: ExecutionState,
  offered: readonly ChildPipelineAuthorization[] | undefined,
): boolean {
  const saved = child.child_pipeline_authorizations ?? [];
  return (offered ?? []).every((grant) =>
    saved.some((kept) => isDeepStrictEqual(kept, grant)),
  );
}
