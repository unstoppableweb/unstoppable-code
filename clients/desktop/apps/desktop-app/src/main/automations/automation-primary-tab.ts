import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';

export type AutomationPrimaryTab =
  | { readonly kind: 'reuse'; readonly chatId: string }
  | { readonly kind: 'create' };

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

export async function readOpenPrimaryChatId(): Promise<string | null> {
  const { readPersonSendPrimaryChatId } =
    await import('../bots/bot-chat-scope');
  return readPersonSendPrimaryChatId(APP_ADVISOR_BOT_ID);
}

export async function isLivePrimaryScopeTab(
  chatId: string,
  primaryChatId: string,
  projectId: string = APP_ADVISOR_PROJECT_ID,
): Promise<boolean> {
  if (chatId === primaryChatId) return false;
  const [{ readSessionChatScope }, { chatTabFieldUnread, isChatTabFieldRead }] =
    await Promise.all([
      import('../services/session-chat-scope-reads'),
      import('../canopy-runtime/daemon-chat-tab-fields'),
    ]);
  const { tabsFile } = await readSessionChatScope(
    projectId,
    BOT_PRIMARY_SCOPE_ID,
    { chatIds: [chatId] },
  );
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file' || tab.role === 'primary' || tab.readOnly)
    return false;
  if (isChatTabFieldRead(tab, 'staleSessionDetected'))
    return tab.staleSessionDetected === undefined;
  if (!isChatTabFieldRead(tab, 'description'))
    throw chatTabFieldUnread('staleSessionDetected');
  return false;
}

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
