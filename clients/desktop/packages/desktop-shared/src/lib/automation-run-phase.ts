import type { ScheduledActivityRun } from '../types';

type RunPhase = Pick<ScheduledActivityRun, 'status' | 'result'>;

/**
 * Whether a run started its workflow and waits for it to end (CAN-9951). Only
 * such a run is `running` with a result: an earlier one has started nothing.
 */
export function automationRunAwaitsWorkflow(run: RunPhase): boolean {
  return (
    run.status === 'running' && run.result?.pipelineExecutionId !== undefined
  );
}

/**
 * Whether a run keeps its routine from being edited, deleted or run again.
 * One that waits for its workflow doesn't: the workflow runs on its own and
 * may wait for days.
 */
export function automationRunHoldsActivity(run: RunPhase): boolean {
  return run.status === 'running' && !automationRunAwaitsWorkflow(run);
}

/**
 * The routines a list shows as running, from runs newest first. A run that
 * waits for its workflow gives way to a newer run that ended, so a workflow
 * paused for days doesn't hide the results since.
 */
export function automationIdsShownRunning(
  runs: readonly Pick<
    ScheduledActivityRun,
    'activityId' | 'status' | 'result'
  >[],
): Set<string> {
  const running = new Set<string>();
  const ended = new Set<string>();
  for (const run of runs) {
    if (run.status === 'running') {
      if (automationRunHoldsActivity(run) || !ended.has(run.activityId))
        running.add(run.activityId);
    } else if (run.status !== 'missed') ended.add(run.activityId);
  }
  return running;
}
