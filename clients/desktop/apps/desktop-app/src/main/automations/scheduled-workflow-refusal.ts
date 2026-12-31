import type { ScheduleTriggerStop } from '@canopy/desktop-shared/lib/schedule-run-event';
import { SCHEDULE_TRIGGER_REQUIRED_MESSAGE } from '@canopy/pipeline-interop/schedule-run-event';

export { SCHEDULE_TRIGGER_REQUIRED_MESSAGE };

export class ScheduledWorkflowRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduledWorkflowRefusal';
  }
}

export class PairedScheduleRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairedScheduleRefusal';
  }
}

export const SCHEDULED_WORKFLOW_REFUSAL_CODE = 'schedule_refused';

export const SCHEDULE_DISPATCH_REQUIRED_MESSAGE =
  "This workflow has no Manual trigger, which an agent's schedules and runs need.";

export function scheduleTriggerStopMessage(stop: ScheduleTriggerStop): string {
  return stop === 'no_trigger'
    ? SCHEDULE_TRIGGER_REQUIRED_MESSAGE
    : SCHEDULE_DISPATCH_REQUIRED_MESSAGE;
}
export const SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE =
  "This workflow's only trigger is Workflow, and its current version wasn't saved by a person. Save or approve it on its page before it runs on a schedule.";
export const SCHEDULE_AUTOMATION_PACKAGE_WORKFLOW_MESSAGE =
  "This schedule runs its workflow with a package installed with the schedule, which a person's approval doesn't cover yet. Ask its publisher for a version with a Manual trigger, then reinstall it.";
export const SCHEDULE_UNREADABLE_PACKAGE_MESSAGE =
  "This workflow's package couldn't be verified. Reinstall it from the share link.";
export const SCHEDULE_LIVE_SHARE_WORKFLOW_MESSAGE =
  'This schedule runs a shared workflow whose only trigger is Workflow. Install the workflow, then schedule the installed copy.';
export const SCHEDULE_PROJECT_WORKFLOW_MESSAGE =
  "A project workflow whose only trigger is Workflow can't run on a schedule yet. Add a Manual trigger to it, or schedule a saved copy.";
