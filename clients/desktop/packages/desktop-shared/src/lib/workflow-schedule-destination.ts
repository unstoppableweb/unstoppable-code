import type { AutomationAction, ScheduledActivity } from '../types';
import { getNextAutomationTriggerRun } from './automations';
import {
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
} from './automation-pipeline-target';
import type { ScheduleTriggerStop } from './schedule-run-event';

export type WorkflowScheduleDestination =
  | { kind: 'chat_action'; action: AutomationAction }
  | {
      kind: 'inputs';
      projectId?: string;
      taskId?: string;
      chatId?: string;
      orchestrator?: true;
    };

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

export function workflowScheduleAgentNotice(
  workflowSchedule: ScheduledActivity['workflowSchedule'],
): 'workflow' | 'schedule' | undefined {
  if (workflowSchedule?.agentOrigin !== true) return undefined;
  return workflowSchedule.agentOriginScope === 'schedule'
    ? 'schedule'
    : 'workflow';
}

export function workflowScheduleStop(
  activity: Pick<ScheduledActivity, 'enabled' | 'workflowSchedule'>,
): ScheduleTriggerStop | undefined {
  return activity.enabled ? activity.workflowSchedule?.triggerStop : undefined;
}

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

export const WORKFLOW_SCHEDULE_STOP_TEXT: Readonly<
  Record<
    ScheduleTriggerStop,
    {
      readonly notice: string;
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
