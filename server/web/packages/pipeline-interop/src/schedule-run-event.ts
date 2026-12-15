/**
 * The schedule rules the desktop scheduler and the shared Bot install gate
 * both apply, so a shared routine is refused with the message a person sees
 * when creating it locally. The web server can't import desktop-shared, so
 * they live here; desktop-shared and the desktop main process re-export them.
 */
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';

/**
 * The event a schedule's run starts from (CAN-5782): `workflow` for a
 * definition that declares `workflow` without `dispatch`, `dispatch` for one
 * that declares `dispatch`, and `unsupported` for one that declares neither,
 * which no schedule may run. A definition that declares both runs as
 * `dispatch`, so no existing schedule changes its event, its inputs or what
 * its child pipelines inherit. The same rule as the cloud runner's
 * `eventNameFor`, so a schedule runs as the same event on this computer and
 * in the cloud. Browser-safe: main and the renderer both call it.
 */
export type ScheduleRunEvent = 'dispatch' | 'workflow' | 'unsupported';

export function scheduleRunEvent(
  triggerTypes: readonly string[],
): ScheduleRunEvent {
  if (triggerTypes.includes('dispatch')) return 'dispatch';
  if (triggerTypes.includes('workflow')) return 'workflow';
  return 'unsupported';
}

/** No schedule runs a definition with neither trigger (CAN-8150). */
export const SCHEDULE_TRIGGER_REQUIRED_MESSAGE =
  "This workflow has no Manual or Workflow trigger, so it can't run on a schedule.";

/** Why a schedule that runs a grouped step in a custom Bot can't save. */
export const SCHEDULE_BOT_GROUP_MESSAGE = `This schedule adds its tasks to a sidebar group, which only ${ORCHESTRATOR_LABEL} tasks can join. Pick ${ORCHESTRATOR_LABEL} as its Bot.`;
