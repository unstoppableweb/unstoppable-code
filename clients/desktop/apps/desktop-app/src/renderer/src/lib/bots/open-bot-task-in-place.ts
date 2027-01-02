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
  readonly taskId: string;
  readonly chatId: string | null;
}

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
