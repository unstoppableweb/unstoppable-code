/**
 * CAN-9022: with the Bots experiment on, each Orchestrator chat automation
 * with no chosen task posts its runs to one tab of its own beside the
 * Orchestrator's Primary chat, instead of a new task per run. The first run
 * opens the tab; later runs reuse it while it is still open; a closed or
 * archived tab is replaced by a new one, remembered from then on. An
 * automation never posts into a person's tab or another automation's.
 */
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';

/** Where a run goes: the automation's open tab, or a new one. */
export type AutomationPrimaryTab =
  | { readonly kind: 'reuse'; readonly chatId: string }
  | { readonly kind: 'create' };

/**
 * Whether the automation's runs go to its own Primary tab while Bots are on:
 * its native Orchestrator chat action with no chosen task, or, for a step of
 * a workflow, the automation's own converted workflow (whose Orchestrator
 * entry step stands for that action). A chosen task or chat keeps its target.
 *
 * A converted workflow is read from what main stores (CAN-4551): the
 * pipeline's owner marker names the automation, and the conversion's inputs
 * on the action are the Orchestrator with no task and no chat. The activity's
 * `ownedPipeline` is a renderer projection and never stored, so it is not
 * read here. A workflow an install bundled keeps its own behavior.
 */
export async function routesToPrimaryTab(
  activity: Pick<ScheduledActivity, 'id' | 'action' | 'installedFrom'>,
  pipelineId?: string,
): Promise<boolean> {
  const { action } = activity;
  if (pipelineId !== undefined) {
    if (
      action.type !== 'worktree_pipeline' ||
      action.pipelineId !== pipelineId ||
      action.inputs?.bot_id !== APP_ADVISOR_BOT_ID ||
      action.inputs.task_id !== undefined ||
      action.inputs.chat_id !== undefined ||
      activity.installedFrom?.bundledPipelineLocalId === pipelineId
    )
      return false;
    const { ownedPipelineId } = await import('./owned-pipeline');
    return ownedPipelineId(activity) === pipelineId;
  }
  return (
    action.type === 'app_advisor_prompt' &&
    action.workEntryId === undefined &&
    (action.botId === undefined || action.botId === APP_ADVISOR_BOT_ID)
  );
}

/**
 * The Orchestrator's current Primary chat while its scope takes new tabs:
 * Bots on and a current Primary, the check + and Cmd/Ctrl+T pass. Null
 * otherwise, and the run keeps today's behavior.
 */
export async function readOpenPrimaryChatId(): Promise<string | null> {
  const { readPersonSendPrimaryChatId } =
    await import('../bots/bot-chat-scope');
  return readPersonSendPrimaryChatId(APP_ADVISOR_BOT_ID);
}

/**
 * Whether `chatId` is still a live chat tab beside the Primary: not closed or
 * archived (both leave the tab list), not read-only or stale, not a file tab
 * and not the Primary itself. The Orchestrator's, or `projectId`'s Bot's
 * (CAN-10217's Events tab).
 */
export async function isLivePrimaryScopeTab(
  chatId: string,
  primaryChatId: string,
  projectId: string = APP_ADVISOR_PROJECT_ID,
): Promise<boolean> {
  if (chatId === primaryChatId) return false;
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const { tabs } = await readChatTabsFile(projectId, BOT_PRIMARY_SCOPE_ID, {
    chatIds: [chatId],
  });
  return tabs.some(
    (tab) =>
      tab.id === chatId &&
      tab.kind !== 'file' &&
      tab.role !== 'primary' &&
      !tab.readOnly &&
      tab.staleSessionDetected === undefined,
  );
}

/**
 * The run's tab, or null when the automation does not route to the Primary
 * scope now. `activities` is the stored list, so a chat ID another record
 * also names (a copied record) is never reused by either.
 */
export async function resolveAutomationPrimaryTab(
  activities: readonly ScheduledActivity[],
  activityId: string,
  pipelineId?: string,
): Promise<AutomationPrimaryTab | null> {
  const activity = activities.find((entry) => entry.id === activityId);
  if (!activity || !(await routesToPrimaryTab(activity, pipelineId)))
    return null;
  const primaryChatId = await readOpenPrimaryChatId();
  if (primaryChatId === null) return null;
  const chatId = activity.primaryTabChatId;
  if (
    chatId === undefined ||
    activities.some(
      (other) => other.id !== activityId && other.primaryTabChatId === chatId,
    )
  )
    return { kind: 'create' };
  return (await isLivePrimaryScopeTab(chatId, primaryChatId))
    ? { kind: 'reuse', chatId }
    : { kind: 'create' };
}

/**
 * A workflow step's view of the same rule: a run an automation started (not
 * one acting for an agent) of that automation's own workflow. Null for any
 * other run, which keeps its task.
 */
export async function automationPrimaryTabForStep(
  caller: Pick<
    PipelineHostActionCaller,
    'initiator' | 'pipelineId' | 'agentOrigin'
  >,
): Promise<AutomationPrimaryTab | null> {
  const { initiator, pipelineId } = caller;
  if (
    initiator?.kind !== 'automation' ||
    pipelineId === undefined ||
    caller.agentOrigin !== undefined
  )
    return null;
  const { getAutomationsService } = await import('./service');
  return getAutomationsService().primaryTabFor(
    initiator.automationId,
    pipelineId,
  );
}

/** Remembers the tab a workflow step created for its automation. */
export async function rememberAutomationPrimaryTabForStep(
  caller: Pick<PipelineHostActionCaller, 'initiator'>,
  chatId: string,
): Promise<void> {
  if (caller.initiator?.kind !== 'automation') return;
  const { getAutomationsService } = await import('./service');
  await getAutomationsService().rememberPrimaryTab(
    caller.initiator.automationId,
    chatId,
  );
}
