/**
 * CAN-10217: a Bot's Events tab beside its Primary chat, as trigger
 * delivery (`bot-trigger-delivery.ts`) creates it and asks whether a send to
 * it waits on a usage limit. Loaded on first use, off main's startup graph.
 */
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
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
import { buildExistingTabDispatchOptions } from '../services/chat-service';
import { readBotPrimary } from './primary-chat';

/**
 * A custom title, not a seed title, so naming the chat after its first
 * message never renames the tab.
 */
const EVENTS_TAB_TITLE = 'Events';

/**
 * Creates the Bot's Events tab. One command id per tab with the same seed,
 * so a replay after a stop returns the first outcome instead of a second
 * tab. Committed only while the Bot still has a Primary.
 */
export async function createEventsTab(
  botId: BotId,
  tab: { readonly id: string; readonly createdAt: string },
): Promise<void> {
  // Main's canonical chat command route, loaded on first use.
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

/**
 * The provider whose usage limit a send to the Events tab waits for (the
 * Bot routine rule, CAN-9815): the tab's model, or the Bot's start model
 * when the tab names none. Anything it can't read waits for nothing.
 */
export async function eventsTabUsageHold(
  botId: BotId,
  chatId: string,
): Promise<string | undefined> {
  try {
    const projectId = projectIdForBotId(botId);
    const tab = await buildExistingTabDispatchOptions(
      projectId,
      BOT_PRIMARY_SCOPE_ID,
      chatId,
    );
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
