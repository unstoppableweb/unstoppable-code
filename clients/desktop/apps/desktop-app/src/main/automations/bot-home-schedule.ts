import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type {
  AutomationAction,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { pipelineAutomationWorkspaceId } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { isBotsExperimentEnabled } from '../bots/gate';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { pipelineMarkerRefusalMessage } from '../pipelines/pipeline-local-metadata-store';
import { userPipelineMetadata } from './workflow-schedules';

export const BOT_HOME_SCHEDULE_OWNER_REFUSAL =
  "Only this Bot's own schedules can run a workflow in its home folder.";
export const BOT_HOME_SCHEDULE_DESTINATION_REFUSAL =
  "A Bot's schedule runs its workflow in the Bot's home folder itself, not in a task, a worktree or a repository there.";
export const BOT_HOME_SCHEDULE_WORKFLOW_REFUSAL =
  "A Bot's home folder runs only a workflow saved in this app. Set the schedule's pipelineSource to 'user'.";
export const BOT_HOME_START_REFUSAL =
  "Only a Bot's own schedule can run a workflow in the Bot's home folder.";
export const BOT_HOME_SCHEDULE_CHILD_WORKFLOW_REFUSAL =
  "A workflow that runs other workflows can't run in a Bot's home folder yet.";
export const BOT_HOME_SCHEDULE_WORKFLOW_AUTHOR_REFUSAL =
  "Another agent last changed this workflow, so it doesn't run in this Bot's home folder. The Bot, or you, can save it again.";

function defaultBotHomeScheduleRefusal(): string {
  return `A schedule can't run a workflow in ${isBotsExperimentEnabled() ? 'your default Bot' : 'the Orchestrator'}'s home folder.`;
}

export function botHomeScheduleBotId(action: AutomationAction): BotId | null {
  if (action.type !== 'worktree_pipeline') return null;
  const workspaceId = pipelineAutomationWorkspaceId(action);
  return workspaceId === undefined ? null : botIdForProjectId(workspaceId);
}

export function isTakeoverAgentSchedule(
  activity: Pick<
    ScheduledActivity,
    'action' | 'agentAuthor' | 'executionLocation'
  >,
): boolean {
  return (
    activity.agentAuthor !== undefined &&
    activity.executionLocation !== 'cloud' &&
    botHomeScheduleBotId(activity.action) === null
  );
}

export function botHomeScheduleRefusal(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
): string | null {
  const { action } = activity;
  const botId = botHomeScheduleBotId(action);
  if (action.type !== 'worktree_pipeline' || botId === null) return null;
  if (botId === APP_ADVISOR_BOT_ID) return defaultBotHomeScheduleRefusal();
  if (
    action.target?.kind !== 'project' ||
    action.repoId !== undefined ||
    action.baseWorktreeId !== undefined
  )
    return BOT_HOME_SCHEDULE_DESTINATION_REFUSAL;
  if (action.pipelineSource !== 'user')
    return BOT_HOME_SCHEDULE_WORKFLOW_REFUSAL;
  const author = activity.agentAuthor?.chat.projectId;
  return author !== undefined &&
    author === pipelineAutomationWorkspaceId(action)
    ? null
    : BOT_HOME_SCHEDULE_OWNER_REFUSAL;
}

export function botHomeWorkflowRefusal(
  activity: Pick<ScheduledActivity, 'action'>,
): string | null {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    botHomeScheduleBotId(action) === null
  )
    return null;
  const pending = pipelineMarkerRefusalMessage(action.pipelineId);
  if (pending !== undefined) return pending;
  const writer = runAgentAuthor(
    userPipelineMetadata(action.pipelineId).agentAuthor,
  );
  return writer === undefined ||
    writer.chat.projectId === pipelineAutomationWorkspaceId(action)
    ? null
    : BOT_HOME_SCHEDULE_WORKFLOW_AUTHOR_REFUSAL;
}

export function botHomeChildWorkflowRefusal(pipeline: Pipeline): string | null {
  return Object.values(pipeline.jobs).some(
    (job) =>
      Array.isArray(job?.steps) &&
      job.steps.some((step) => step?.uses === 'builtin/run-pipeline'),
  )
    ? BOT_HOME_SCHEDULE_CHILD_WORKFLOW_REFUSAL
    : null;
}

export async function botHomeScheduleCwd(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
  prepare: boolean,
): Promise<string> {
  const refusal =
    botHomeScheduleRefusal(activity) ?? botHomeWorkflowRefusal(activity);
  if (refusal !== null) throw new Error(refusal);
  const botId = botHomeScheduleBotId(activity.action);
  if (botId === null) throw new Error('This schedule runs in no Bot home.');
  if (botId === APP_ADVISOR_BOT_ID)
    throw new Error(defaultBotHomeScheduleRefusal());
  const bots = await import('../bots/bot-services-runtime');
  if (prepare) return bots.ensureBotTurnHome(botId);
  await bots.assertCustomBotHomeAvailable(botId);
  return bots.getBotHomeService().customBotHomeDir(botId);
}
