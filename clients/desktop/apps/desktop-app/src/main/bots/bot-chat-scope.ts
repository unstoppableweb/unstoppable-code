import { APP_ADVISOR_WORKTREE_ID } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { assertBotTurnHomeAvailable } from './bot-home';
import { isBotsExperimentEnabled } from './gate';
import { readBotPrimary } from './primary-chat';
import { getBotRegistryStore } from './registry-store';

/**
 * Which chat a Bot scope check admits (CAN-7400 F1/F2):
 *
 * - `send`: a turn in an existing or new chat of a Work Entry of the Bot, or
 *   the Bot's current Primary chat or another live chat tab in its Primary
 *   scope (the Orchestrator's only while the Bots experiment is on, BOTS-20).
 * - `create`: a new tab in a Work Entry of the Bot, or in its Primary scope
 *   beside the Primary while the Bot has one (owner decision 2026-12-03).
 */
export type BotChatScopeEffect = 'send' | 'create';

/**
 * Refuses a chat effect on a Bot project before anything durable, for every
 * caller of the host's chat IPC (this computer's windows and Remote Control
 * alike):
 *
 * - F1: a custom Bot must be active with the Bots experiment on, and its
 *   folder link-free (`assertBotTurnHomeAvailable`, which throws
 *   `BotHomeUnavailableError` with its typed `reason`).
 * - F2: the scope must be a Work Entry of the Bot's own project, or its
 *   Primary scope while the Bot has a current Primary: a new tab there, or a
 *   send naming the Primary or a live chat tab beside it
 *   (`isBotHomeSendChat`). Any other scope (another Bot's entry, a phantom
 *   entry, the Orchestrator's legacy global slot) is refused, for every Bot
 *   project including the Orchestrator.
 *
 * Non-Bot projects pass unchanged.
 */
export async function assertBotChatScope(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId?: string | null;
  },
  effect: BotChatScopeEffect,
): Promise<void> {
  const { projectId, worktreeId } = target;
  if (!isBotProjectId(projectId)) return;
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    worktreeId === APP_ADVISOR_WORKTREE_ID
  )
    throw new Error('App Advisor legacy global chats are read-only.');
  const botId = await assertBotTurnHomeAvailable(projectId);
  if (worktreeId === BOT_PRIMARY_SCOPE_ID) {
    // Owner decision (2026-12-03): the Primary scope also holds chat tabs a
    // person adds beside the Primary with + or Cmd/Ctrl+T, for every Bot
    // that has a current Primary. A new tab needs only the current Primary;
    // a send names the Primary or one of those live chat tabs.
    if (
      effect === 'create'
        ? (await readPersonSendPrimaryChatId(botId)) !== null
        : typeof target.chatId === 'string' &&
          (await isBotHomeSendChat(projectId, botId, target.chatId))
    )
      return;
    throw new Error("This Bot's Primary chat is not available here.");
  }
  const entryIds = await listWorkEntryIds(projectId);
  if (!entryIds.includes(worktreeId))
    throw new Error(`Unknown App Advisor Work Entry ${worktreeId}.`);
}

/**
 * The chat a person's own send may address in the Bot's Primary scope, or
 * null: the Bot's current Primary (`readBotPrimary`), the Orchestrator's only
 * while the Bots experiment is on (BOTS-20), the same chat the Orchestrator
 * page, Remote Control and agents address. The Orchestrator's registry is
 * loaded first, since its Primary is not repaired on this path.
 */
export async function readPersonSendPrimaryChatId(
  botId: string,
): Promise<string | null> {
  if (botId === APP_ADVISOR_BOT_ID) {
    if (!isBotsExperimentEnabled()) return null;
    await getBotRegistryStore().loadForRead();
  }
  // Reads the gate again after the load, so Bots turning off meanwhile refuses.
  return readBotPrimary(botId)?.chatId ?? null;
}

/**
 * Whether a send may address `chatId` in the Bot's Primary scope: the Bot's
 * current Primary, or a live chat tab (not a file tab) a person added beside
 * it while the Bot has a Primary (owner decision 2026-12-03). A chat ID with
 * no tab there is refused, so a send never mints a tab in a Bot's home. The
 * one rule for a send into a Bot's home; `assertBotChatScope` and the send
 * itself both use it.
 */
export async function isBotHomeSendChat(
  projectId: string,
  botId: string,
  chatId: string,
): Promise<boolean> {
  const primaryChatId = await readPersonSendPrimaryChatId(botId);
  if (primaryChatId === null) return false;
  if (chatId === primaryChatId) return true;
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const tabs = await readChatTabsFile(projectId, BOT_PRIMARY_SCOPE_ID, {
    chatIds: [chatId],
  });
  return tabs.tabs.some((tab) => tab.id === chatId && tab.kind !== 'file');
}

/**
 * Refuses a new Work Entry (Task) of a custom Bot that is unknown, deleted or
 * hidden by the Bots experiment (CAN-7400 F1), before the entry is written.
 * The default Bot and non-Bot projects pass unchanged.
 */
export async function assertBotAdmitsNewTask(projectId: string): Promise<void> {
  if (!isBotProjectId(projectId)) return;
  await assertBotTurnHomeAvailable(projectId);
}
