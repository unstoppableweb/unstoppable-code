import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/types/pipeline';
import {
  isExecutionStateWriteRefusal,
  listExecutionSummaries,
  loadExecutionState,
  loadExecutionStateRevision,
  requestExecutionCancellation,
  saveExecutionStateIfUnchanged,
} from './execution-state';
import {
  cancelPausedExecutionState,
  childExecutionIdsOf,
  cleanupExecutionTempDir,
  isTerminalExecutionStatus,
} from './pipeline-executor';
import type { ExecutionRuntime } from './types';

/**
 * `interrupted_runs: supersede`: a new top-level run of a pipeline settles the
 * earlier runs of that pipeline that only an app stop or crash left paused
 * (`app_shutdown`, or `core_lost` when the run's desktop core went away),
 * with their child runs. Such a run is obsolete once a newer one starts: its
 * steps would resume against state (a checkout, a lock) the newer run has
 * since replaced. Each is cancelled with `superseded_by` naming the newer run
 * and keeps its logs and completed steps. For such a pipeline a newer start
 * takes precedence over an automatic resume that has not started: whichever
 * write lands first wins, since a resume refuses a cancelled run and changes
 * the revision this pass is fenced on.
 *
 * Only the same pipeline, owner (`execution_context`) and place (project and
 * worktree) count, and only runs that started earlier. A run that is running,
 * or waits on a person, sign-in or a usage limit, is kept, and so is a run
 * whose child is. Every write is fenced on the revision just read, so a
 * resume or another start racing it wins and the run is left as it is.
 */

type SupersessionRuntime = Pick<
  ExecutionRuntime,
  'executionsDir' | 'tempRootDir' | 'lifecycle'
>;

export interface SupersessionHooks {
  /**
   * Runs just before a run's fenced cancel write, as a cancel retires the
   * run's paused agents before it starts.
   */
  readonly beforeSettle?: (executionId: string) => Promise<void>;
  /**
   * A run that could not be read or settled. It is left as it is and the pass
   * goes on with the next run.
   */
  readonly onRunFailed?: (executionId: string, error: unknown) => void;
}

interface Pass {
  readonly supersededBy: string;
  readonly runtime: SupersessionRuntime;
  readonly hooks: SupersessionHooks;
  readonly tree: Tree;
  readonly settled: ExecutionState[];
}

/** Pause kinds that mean the app or its core stopped under the run. */
const INTERRUPTIONS: ReadonlySet<string> = new Set([
  'app_shutdown',
  'core_lost',
]);

/**
 * Runs nested this deep or deeper are not walked: the eligibility check then
 * keeps the run, and the settle walk stops there. (A plain cancel's cascade
 * has no depth bound; it is bounded by the runs it visits.)
 */
const MAX_DEPTH = 8;

/** The stored runs, by id and by parent. */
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

/** The child runs a run names or that name it as their parent. */
function childIds(state: ExecutionState, tree: Tree): string[] {
  return [
    ...new Set([
      ...childExecutionIdsOf(state),
      ...(tree.children.get(state.id) ?? []),
    ]),
  ];
}

/** Paused by an app stop or crash alone: no person, sign-in or limit waits. */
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

/**
 * Whether every unfinished run under `state` is paused only by an
 * interruption. Ended runs are walked through their summaries (a grandchild
 * waiting on a person under an ended child keeps the whole run); only an
 * unfinished one is read in full. A child that cannot be read throws, so its
 * run is kept.
 */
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
    // Strictly earlier: two starts in the same millisecond never supersede
    // each other, which leaves both as they are.
    Date.parse(summary.started_at) < Date.parse(started.started_at) &&
    summary.execution_context === started.execution_context &&
    summary.project_id === started.project_id &&
    summary.worktree_id === started.worktree_id
  );
}

/**
 * Cancels one run paused only by an interruption as superseded, then its
 * paused children. The run is read again under its revision: one that
 * changed, or that another process owns, is left and yields false.
 */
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
  // Before the write, as a cancel retires agents before it starts. The
  // record only offers paused agents as Ledger owners; a resume that wins
  // the write consumes its checkpoint and retires them anyway.
  await pass.hooks.beforeSettle?.(executionId);
  const cancelled = cancelPausedExecutionState(state);
  cancelled.superseded_by = {
    execution_id: supersededBy,
    superseded_at: cancelled.completed_at ?? new Date().toISOString(),
  };
  // The new run's id is in `superseded_by`; the message stays plain.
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

/**
 * Settles the interrupted runs under `parentId`. Ended runs are walked through
 * their summaries; only a paused one is read in full. Under a parent this
 * pass just cancelled, a child that it could not settle is asked to stop,
 * since nothing could take its result.
 */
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
        // A child that already ended can still hold interrupted children.
        await settleSubtree(id, [], pass, depth + 1, false);
        continue;
      }
      if (
        summary.status === 'paused' &&
        (await settleSuperseded(id, pass, depth + 1))
      )
        continue;
      if (!parentCancelled) continue;
      // Not settled here (it started running, or changed since the check):
      // its durable request makes its executor, the next orphan recovery or
      // a later cancel settle it.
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

/**
 * Settles what `started` supersedes and returns each run it cancelled, parents
 * before their children. Nothing happens unless `started` is a top-level run
 * of a pipeline that declares `interrupted_runs: supersede`. A run another
 * writer changed first is skipped, so calling it twice, or from two starts at
 * once, cancels each run at most once.
 */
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
    // One run that cannot be read or settled never stops the others.
    try {
      if (summary.status === 'paused')
        await settleSuperseded(summary.id, pass, 0);
      else if (isTerminalExecutionStatus(summary.status))
        // An earlier run that already ended can have left interrupted
        // children, for example one cancelled before its cancel reached them.
        await settleSubtree(summary.id, [], pass, 0, false);
    } catch (error) {
      hooks.onRunFailed?.(summary.id, error);
    }
  }
  return pass.settled;
}
