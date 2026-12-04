import type { BotsClient } from '@canopy/app-core';
import {
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { requestChatPanelReveal } from '@/lib/chatPanelReveal';
import { admitSelectedCustomBot } from '@/stores/chat/bot-write-admission';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export interface BotTaskTarget {
  readonly botId: BotId;
  /** The Bot's Work Entry. */
  readonly taskId: string;
  readonly chatId: string | null;
}

/**
 * Shows a Bot's own Task in this Orchestrator view, where the card that
 * opens it sits (CAN-8874): the docked Bot page or the Bot window, never a
 * new window. It is the selection main's `select_bot` command runs
 * (`botRendererStart.ts`): a custom Bot must pass this view's write guard
 * first (fail closed), then its scope loads without opening its Primary
 * chat, then the named chat or the Task is selected and revealed. Resolves
 * to whether the Task shows.
 */
export async function openBotTaskInPlace(
  target: BotTaskTarget,
  bots: Pick<BotsClient, 'list'> | undefined,
): Promise<boolean> {
  const projectId = projectIdForBotId(target.botId);
  if (
    projectId !== APP_ADVISOR_PROJECT_ID &&
    !(await admitSelectedCustomBot(projectId, bots))
  ) {
    return false;
  }
  await useStandaloneChatStore
    .getState()
    .initializeScoped(projectId, { openPrimary: false });
  const store = useStandaloneChatStore.getState();
  const selected =
    target.chatId !== null
      ? await store.selectChat(target.chatId)
      : await store.selectWorkEntry(target.taskId);
  if (!selected) return false;
  if (target.chatId !== null) {
    const { activeWorkEntryId, activeChatProjectId } =
      useStandaloneChatStore.getState();
    if (activeWorkEntryId !== null) {
      requestChatPanelReveal(
        activeChatProjectId,
        activeWorkEntryId,
        target.chatId,
      );
    }
  }
  return true;
}
