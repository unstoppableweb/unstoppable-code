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
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { pipelineMarkerRefusalMessage } from '../pipelines/pipeline-local-metadata-store';
import { userPipelineMetadata } from './workflow-schedules';

/**
 * CAN-10644: a Bot's own workflow schedule runs in the Bot's home folder.
 *
 * The schedule is an ordinary `worktree_pipeline` whose project is the Bot's
 * project (`bot--<ulid>`) with `target: { kind: 'project' }`, so the workflow
 * target the Bot's settings list (`projectWorkflowTarget`) already names that
 * Bot. These are the rules main applies at save and at every run, before it
 * reads anything else about the destination:
 *
 * - only a custom Bot's home; the Orchestrator's home is app data;
 * - only its project folder: no task, new worktree, repository or base
 *   worktree, which a Bot's home doesn't have;
 * - only a workflow saved in this app, whose content main stores, never a
 *   repository file in the home or a live share;
 * - only that Bot's own schedule: the agent that wrote the schedule (its
 *   stored `agentAuthor`) wrote it from a chat in that same Bot. A person's
 *   schedule, another Bot's, an agent in a project and the workflow
 *   assistant are all refused, so nobody points an unattended run at a
 *   Bot's home but the Bot;
 * - only a workflow this Bot or a person wrote last
 *   (`botHomeWorkflowRefusal`): another agent's write to the workflow the
 *   schedule runs stops it running in the home until the Bot or a person
 *   saves it again;
 * - and, for now, only a workflow that runs no other workflow
 *   (`botHomeChildWorkflowRefusal`), so no child another agent wrote reaches
 *   the home through it.
 *
 * The pipeline start applies all of them again to the definition core
 * admitted for the run (`botHomeStartRefusal` in pipeline-handlers.ts), so
 * the checks hold for the steps that actually run.
 */

export const BOT_HOME_SCHEDULE_OWNER_REFUSAL =
  "Only this Bot's own schedules can run a workflow in its home folder.";
export const BOT_HOME_SCHEDULE_ORCHESTRATOR_REFUSAL =
  "A schedule can't run a workflow in the Orchestrator's home folder.";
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

/**
 * The Bot whose home `action` runs in, or null when it runs anywhere else.
 * The Orchestrator counts, so it can be refused rather than read as a
 * project.
 */
export function botHomeScheduleBotId(action: AutomationAction): BotId | null {
  if (action.type !== 'worktree_pipeline') return null;
  const workspaceId = pipelineAutomationWorkspaceId(action);
  return workspaceId === undefined ? null : botIdForProjectId(workspaceId);
}

/**
 * Why `activity` may not run its workflow in the Bot home it names, or null
 * when it may (or names no Bot home). Pure: the Bot's own availability is
 * checked where its home is read.
 */
export function botHomeScheduleRefusal(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
): string | null {
  const { action } = activity;
  const botId = botHomeScheduleBotId(action);
  if (action.type !== 'worktree_pipeline' || botId === null) return null;
  if (botId === APP_ADVISOR_BOT_ID)
    return BOT_HOME_SCHEDULE_ORCHESTRATOR_REFUSAL;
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

/**
 * Why the workflow `activity` runs may not run in its Bot's home now: its
 * last agent writer is another agent, or a write's author is still pending.
 * A workflow a person saved last (no agent author, or the workflow
 * assistant's, which is theirs) or the Bot itself wrote last may run. Reads
 * the workflow's stored metadata.
 */
export function botHomeWorkflowRefusal(
  activity: Pick<ScheduledActivity, 'action'>,
): string | null {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    botHomeScheduleBotId(action) === null
  )
    return null;
  // A write whose author isn't recorded yet (its marker is pending) may
  // already have replaced the content: its writer is unknown, so refuse.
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

/**
 * Why `pipeline` may not run in a Bot's home: it runs another workflow.
 * `builtin/run-pipeline` is the only step that starts a child workflow
 * today (`childPipeline` in background-execution-context.ts); a new one
 * belongs here too.
 */
export function botHomeChildWorkflowRefusal(pipeline: Pipeline): string | null {
  return Object.values(pipeline.jobs).some(
    (job) =>
      Array.isArray(job?.steps) &&
      job.steps.some((step) => step?.uses === 'builtin/run-pipeline'),
  )
    ? BOT_HOME_SCHEDULE_CHILD_WORKFLOW_REFUSAL
    : null;
}

/**
 * The home folder `activity`'s run works in, once its rules pass and the Bot
 * is active with a link-free folder. A save only checks the home; a run
 * (`prepare`) also scaffolds it as a turn of the Bot would. Throws the
 * refusal, or the Bot home's own unavailable error.
 */
export async function botHomeScheduleCwd(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
  prepare: boolean,
): Promise<string> {
  const refusal =
    botHomeScheduleRefusal(activity) ?? botHomeWorkflowRefusal(activity);
  if (refusal !== null) throw new Error(refusal);
  const botId = botHomeScheduleBotId(activity.action);
  // Both cases are refused above; these narrow `botId` to a custom Bot.
  if (botId === null) throw new Error('This schedule runs in no Bot home.');
  if (botId === APP_ADVISOR_BOT_ID)
    throw new Error(BOT_HOME_SCHEDULE_ORCHESTRATOR_REFUSAL);
  const bots = await import('../bots/bot-services-runtime');
  if (prepare) return bots.ensureBotTurnHome(botId);
  await bots.assertCustomBotHomeAvailable(botId);
  return bots.getBotHomeService().customBotHomeDir(botId);
}
