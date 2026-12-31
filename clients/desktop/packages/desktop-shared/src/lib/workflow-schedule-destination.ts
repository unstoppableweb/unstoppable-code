import type { AutomationAction, ScheduledActivity } from '../types';
import { getNextAutomationTriggerRun } from './automations';
import {
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
} from './automation-pipeline-target';
import type { ScheduleTriggerStop } from './schedule-run-event';

/**
 * Where a workflow schedule runs (CAN-5782): the chat action its owned
 * pipeline stands for, or the destination its action or run values name.
 */
export type WorkflowScheduleDestination =
  | { kind: 'chat_action'; action: AutomationAction }
  | {
      kind: 'inputs';
      /** The action's project, else `project_id`. */
      projectId?: string;
      /** A worktree in a code project, a Work Entry in a Cowork one. */
      taskId?: string;
      chatId?: string;
      /** The run values name the Orchestrator (`bot_id`), not a project. */
      orchestrator?: true;
    };

/**
 * The one answer to "where does this schedule run?" (CAN-5782). A workflow
 * schedule usually stores a global `worktree_pipeline`, so reading its
 * action alone finds nothing. An owner's projected chat action names it,
 * kept when other schedules share the pipeline; otherwise the action's own
 * project and task do, when its target names them, and else the record's
 * `project_id`, `task_id` and `chat_id` inputs. `undefined` for a record
 * that isn't a workflow schedule.
 */
export function workflowScheduleDestination(
  activity: Pick<
    ScheduledActivity,
    'action' | 'ownedPipeline' | 'workflowSchedule'
  >,
): WorkflowScheduleDestination | undefined {
  if (activity.workflowSchedule === undefined) return undefined;
  const chatAction = activity.ownedPipeline?.chatAction;
  if (chatAction !== undefined)
    return { kind: 'chat_action', action: chatAction };
  const stored = activity.ownedPipeline?.storedAction ?? activity.action;
  if (stored.type !== 'worktree_pipeline') return undefined;
  const inputs = stored.inputs ?? {};
  const projectId = pipelineAutomationWorkspaceId(stored) ?? inputs.project_id;
  const taskId = pipelineAutomationTaskId(stored) ?? inputs.task_id;
  return {
    kind: 'inputs',
    ...(projectId ? { projectId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(inputs.chat_id ? { chatId: inputs.chat_id } : {}),
    ...(inputs.bot_id ? { orchestrator: true } : {}),
  };
}

/**
 * Which agent notice a workflow schedule shows (CAN-8149): `'workflow'` or
 * `'schedule'` while its runs keep an agent's restrictions, else
 * `undefined`. A host older than CAN-8149 sends only `agentOrigin`, so a
 * missing scope reads as `'workflow'`, the wording it showed before.
 */
export function workflowScheduleAgentNotice(
  workflowSchedule: ScheduledActivity['workflowSchedule'],
): 'workflow' | 'schedule' | undefined {
  if (workflowSchedule?.agentOrigin !== true) return undefined;
  return workflowSchedule.agentOriginScope === 'schedule'
    ? 'schedule'
    : 'workflow';
}

/**
 * Why a switched-on workflow schedule can't run (CAN-8150), as main
 * projects it from the rule its fires apply (`scheduleTriggerStop`), else
 * `undefined`. A schedule a person switched off reads as off, not stopped;
 * its stored switch is never turned off, so restoring the trigger runs it
 * again. A host older than CAN-8150 sends no `triggerStop`.
 */
export function workflowScheduleStop(
  activity: Pick<ScheduledActivity, 'enabled' | 'workflowSchedule'>,
): ScheduleTriggerStop | undefined {
  return activity.enabled ? activity.workflowSchedule?.triggerStop : undefined;
}

/**
 * A schedule's next run time (CAN-8150): none while it is off or stopped,
 * since its next fire would be skipped. The Library and the Workflows
 * panel's Upcoming list show it; the Trigger tab hides its schedule's
 * preview while `workflowScheduleStop` answers.
 */
export function workflowScheduleNextRun(
  activity: Pick<
    ScheduledActivity,
    'enabled' | 'workflowSchedule' | 'schedule'
  >,
  now: Date,
): Date | null {
  return activity.enabled && workflowScheduleStop(activity) === undefined
    ? getNextAutomationTriggerRun(activity.schedule, now)
    : null;
}

/** What a stopped schedule shows (CAN-8150), by why it stopped. */
export const WORKFLOW_SCHEDULE_STOP_TEXT: Readonly<
  Record<
    ScheduleTriggerStop,
    {
      /** Under its row on the workflow's Trigger tab. */
      readonly notice: string;
      /** Its Library row's warning line. */
      readonly attention: string;
    }
  >
> = {
  manual_missing: {
    notice:
      "Stopped. An agent created this schedule, and an agent's schedules need a Manual trigger. Turn Manual back on to run it again.",
    attention: 'Stopped: needs a Manual trigger',
  },
  no_trigger: {
    notice:
      'Stopped. This workflow has no Manual or Workflow trigger. Turn one back on to run it again.',
    attention: 'Stopped: needs a Manual or Workflow trigger',
  },
};
