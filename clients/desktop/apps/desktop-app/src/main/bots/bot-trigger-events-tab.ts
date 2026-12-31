import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import type { AiCreditsRoutingState } from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { resolveBotChatStartSelection } from '../agents/agent-default-model';
import { resolveAiCreditsRoutingActivation } from '../agents/ai-credits-routing';
import { getProviderUsageLockState } from '../agents/provider-usage-lock';
import { usageHoldProvider } from '../automations/bot-routine-usage-hold';
import { readPreferencesFile } from '../lib/preferences-store';
import { readBotPrimary } from './primary-chat';

const EVENTS_TAB_TITLE = 'Events';

export async function createEventsTab(
  botId: BotId,
  tab: { readonly id: string; readonly createdAt: string },
): Promise<void> {
  const { dispatchCanonicalChatCommand } = await import('../ipc/chat');
  await dispatchCanonicalChatCommand(
    {
      schemaVersion: 1,
      commandId: `bot-trigger-events-${tab.id}`,
      projectId: projectIdForBotId(botId),
      worktreeId: BOT_PRIMARY_SCOPE_ID,
      command: {
        type: 'chat.create_tab',
        tabId: tab.id,
        seedTab: {
          ...createPersistedChatTab({
            id: tab.id,
            createdAt: tab.createdAt,
            title: EVENTS_TAB_TITLE,
          }),
          customTitle: EVENTS_TAB_TITLE,
        },
      },
    },
    {
      preserveActiveTab: true,
      canCommitCreate: () => readBotPrimary(botId) !== null,
    },
  );
}

async function eventsTabSettings(
  projectId: string,
  chatId: string,
): Promise<{ model?: string; aiCreditsRouting?: AiCreditsRoutingState }> {
  const { readHostedBotChat } =
    await import('../app-advisor/hosted-bot-watcher');
  const chat = await readHostedBotChat(
    { projectId, worktreeId: BOT_PRIMARY_SCOPE_ID, chatId },
    () => Promise.resolve({}),
  );
  if (!chat) throw new Error('The Events tab is not available.');
  return { model: chat.model };
}

export async function eventsTabUsageHold(
  botId: BotId,
  chatId: string,
): Promise<string | undefined> {
  try {
    const projectId = projectIdForBotId(botId);
    const tab = await eventsTabSettings(projectId, chatId);
    const model =
      tab.model ??
      (
        await resolveBotChatStartSelection(
          await readPreferencesFile(),
          projectId,
          { persistLane: false },
        )
      ).model;
    return usageHoldProvider(
      {
        model,
        ...(tab.aiCreditsRouting
          ? { aiCreditsRouting: tab.aiCreditsRouting }
          : {}),
      },
      {
        isLocked: (provider) => getProviderUsageLockState(provider).locked,
        routesThroughAiCredits: (provider, routing) =>
          resolveAiCreditsRoutingActivation(routing, provider) !== null,
      },
    );
  } catch {
    return undefined;
  }
}
