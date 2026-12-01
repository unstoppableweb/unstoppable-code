import { APP_ADVISOR_WORKTREE_ID } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { assertBotTurnHomeAvailable } from './bot-home';
import { readBotPrimary } from './primary-chat';

/**
 * Which chat a Bot scope check admits (CAN-7400 F1/F2):
 *
 * - `send`: a turn in an existing or new chat of a Work Entry of the Bot, or
 *   the Bot's current Primary chat in its Primary scope.
 * - `create`: a new tab in a Work Entry of the Bot. The Primary scope holds
 *   only the Primary, which the host provisions itself.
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
 * - F2: the scope must be a Work Entry of the Bot's own project, or, for a
 *   send, its Primary scope naming its current Primary chat. Any other scope
 *   (another Bot's entry, a phantom entry, the Orchestrator's legacy global
 *   slot) is refused, for every Bot project including the Orchestrator.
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
  if (botId !== APP_ADVISOR_BOT_ID && worktreeId === BOT_PRIMARY_SCOPE_ID) {
    const primary = readBotPrimary(botId);
    if (
      effect === 'send' &&
      primary !== null &&
      typeof target.chatId === 'string' &&
      target.chatId === primary.chatId
    )
      return;
    throw new Error("This Bot's Primary chat is not available here.");
  }
  const entryIds = await listWorkEntryIds(projectId);
  if (!entryIds.includes(worktreeId))
    throw new Error(`Unknown App Advisor Work Entry ${worktreeId}.`);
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
