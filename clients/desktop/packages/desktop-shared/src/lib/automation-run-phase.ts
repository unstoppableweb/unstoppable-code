import { automationRunHoldsActivity } from '@canopy/protocol/automations';
import type { ScheduledActivityRun } from '../types';

export {
  automationRunAwaitsWorkflow,
  automationRunHoldsActivity,
} from '@canopy/protocol/automations';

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
