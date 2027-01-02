import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/types/pipeline';
import {
  childExecutionIdsOf,
  isExecutionStateWriteRefusal,
  listExecutionSummaries,
  loadExecutionState,
  loadExecutionStateRevision,
  requestExecutionCancellation,
  saveExecutionStateIfUnchanged,
} from './execution-state';
import {
  cancelPausedExecutionState,
  cleanupExecutionTempDir,
  isTerminalExecutionStatus,
} from './pipeline-executor';
import type { ExecutionRuntime } from './types';

type SupersessionRuntime = Pick<
  ExecutionRuntime,
  'executionsDir' | 'tempRootDir' | 'lifecycle'
>;

export interface SupersessionHooks {
  readonly beforeSettle?: (executionId: string) => Promise<void>;
  readonly onRunFailed?: (executionId: string, error: unknown) => void;
}

interface Pass {
  readonly supersededBy: string;
  readonly runtime: SupersessionRuntime;
  readonly hooks: SupersessionHooks;
  readonly tree: Tree;
  readonly settled: ExecutionState[];
}

const INTERRUPTIONS: ReadonlySet<string> = new Set([
  'app_shutdown',
  'core_lost',
]);

const MAX_DEPTH = 8;

interface Tree {
  readonly summaries: ReadonlyMap<string, ExecutionSummary>;
  readonly children: ReadonlyMap<string, readonly string[]>;
}

function treeOf(summaries: readonly ExecutionSummary[]): Tree {
  const children = new Map<string, string[]>();
  for (const summary of summaries) {
    if (!summary.parent_execution_id) continue;
    const list = children.get(summary.parent_execution_id) ?? [];
    list.push(summary.id);
    children.set(summary.parent_execution_id, list);
  }
  return {
    summaries: new Map(summaries.map((summary) => [summary.id, summary])),
    children,
  };
}

function childIds(state: ExecutionState, tree: Tree): string[] {
  return [
    ...new Set([
      ...childExecutionIdsOf(state),
      ...(tree.children.get(state.id) ?? []),
    ]),
  ];
}

function pausedOnlyByInterruption(state: ExecutionState): boolean {
  return (
    state.status === 'paused' &&
    state.pending_pauses.length === 0 &&
    state.pending_input === undefined &&
    state.authentication_pause === undefined &&
    (state.status_reasons.length > 0 ||
      state.shutdown_checkpoint !== undefined) &&
    state.status_reasons.every((reason) => INTERRUPTIONS.has(reason.kind))
  );
}

async function subtreeInterruptedOnly(
  state: ExecutionState,
  executionsDir: string,
  tree: Tree,
  depth: number,
): Promise<boolean> {
  return childrenInterruptedOnly(
    state.id,
    childIds(state, tree),
    executionsDir,
    tree,
    depth,
  );
}

async function childrenInterruptedOnly(
  parentId: string,
  ids: readonly string[],
  executionsDir: string,
  tree: Tree,
  depth: number,
): Promise<boolean> {
  if (depth >= MAX_DEPTH) return false;
  for (const id of ids) {
    const summary = tree.summaries.get(id);
    if (summary && summary.parent_execution_id !== parentId) continue;
    if (summary && isTerminalExecutionStatus(summary.status)) {
      if (
        !(await childrenInterruptedOnly(
          id,
          tree.children.get(id) ?? [],
          executionsDir,
          tree,
          depth + 1,
        ))
      )
        return false;
      continue;
    }
    const child = await loadExecutionState(id, executionsDir);
    if (!child || child.parent_execution_id !== parentId) continue;
    if (isTerminalExecutionStatus(child.status)) continue;
    if (
      !pausedOnlyByInterruption(child) ||
      !(await subtreeInterruptedOnly(child, executionsDir, tree, depth + 1))
    )
      return false;
  }
  return true;
}

function sameOwnerAndPlace(
  summary: ExecutionSummary,
  started: ExecutionState,
): boolean {
  return (
    summary.pipeline_id === started.pipeline_id &&
    summary.id !== started.id &&
    !summary.parent_execution_id &&
    Date.parse(summary.started_at) < Date.parse(started.started_at) &&
    summary.execution_context === started.execution_context &&
    summary.project_id === started.project_id &&
    summary.worktree_id === started.worktree_id
  );
}

async function settleSuperseded(
  executionId: string,
  pass: Pass,
  depth: number,
): Promise<boolean> {
  const { runtime, supersededBy } = pass;
  const observed = await loadExecutionStateRevision(
    executionId,
    runtime.executionsDir,
  );
  const state = observed?.state;
  if (
    !observed ||
    !state ||
    !pausedOnlyByInterruption(state) ||
    !(await subtreeInterruptedOnly(
      state,
      runtime.executionsDir,
      pass.tree,
      depth,
    ))
  )
    return false;
  await pass.hooks.beforeSettle?.(executionId);
  const cancelled = cancelPausedExecutionState(state);
  cancelled.superseded_by = {
    execution_id: supersededBy,
    superseded_at: cancelled.completed_at ?? new Date().toISOString(),
  };
  cancelled.error =
    depth === 0
      ? 'A newer run of this workflow replaced this run, which had stopped when the app quit or crashed.'
      : 'A newer run replaced the run this one belongs to, which had stopped when the app quit or crashed.';
  try {
    if (
      !(await saveExecutionStateIfUnchanged(
        cancelled,
        runtime.executionsDir,
        observed.revision,
        { cancellation: 'clear_after', durable: true },
      ))
    )
      return false;
  } catch (error) {
    if (isExecutionStateWriteRefusal(error, 'owned_by_other_process'))
      return false;
    throw error;
  }
  runtime.lifecycle?.onExecutionStart?.(state);
  runtime.lifecycle?.onExecutionSettled?.(cancelled);
  await cleanupExecutionTempDir(cancelled, runtime);
  pass.settled.push(cancelled);
  await settleSubtree(state.id, childIds(state, pass.tree), pass, depth, true);
  return true;
}

async function settleSubtree(
  parentId: string,
  namedChildren: readonly string[],
  pass: Pass,
  depth: number,
  parentCancelled: boolean,
): Promise<void> {
  if (depth >= MAX_DEPTH) return;
  const ids = new Set([
    ...namedChildren,
    ...(pass.tree.children.get(parentId) ?? []),
  ]);
  for (const id of ids) {
    const summary = pass.tree.summaries.get(id);
    if (summary?.parent_execution_id !== parentId) continue;
    try {
      if (isTerminalExecutionStatus(summary.status)) {
        await settleSubtree(id, [], pass, depth + 1, false);
        continue;
      }
      if (
        summary.status === 'paused' &&
        (await settleSuperseded(id, pass, depth + 1))
      )
        continue;
      if (!parentCancelled) continue;
      const child = await loadExecutionState(id, pass.runtime.executionsDir);
      if (child && !isTerminalExecutionStatus(child.status)) {
        await pass.hooks.beforeSettle?.(id);
        await requestExecutionCancellation(id, pass.runtime.executionsDir);
      }
    } catch (error) {
      pass.hooks.onRunFailed?.(id, error);
    }
  }
}

export async function supersedeInterruptedRuns(
  started: ExecutionState,
  runtime: SupersessionRuntime,
  hooks: SupersessionHooks = {},
): Promise<ExecutionState[]> {
  if (
    started.pipeline_snapshot.interrupted_runs !== 'supersede' ||
    started.parent_execution_id !== undefined
  )
    return [];
  const summaries = await listExecutionSummaries(runtime.executionsDir);
  const pass: Pass = {
    supersededBy: started.id,
    runtime,
    hooks,
    tree: treeOf(summaries),
    settled: [],
  };
  for (const summary of summaries) {
    if (!sameOwnerAndPlace(summary, started)) continue;
    try {
      if (summary.status === 'paused')
        await settleSuperseded(summary.id, pass, 0);
      else if (isTerminalExecutionStatus(summary.status))
        await settleSubtree(summary.id, [], pass, 0, false);
    } catch (error) {
      hooks.onRunFailed?.(summary.id, error);
    }
  }
  return pass.settled;
}
