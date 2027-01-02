import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  chatTurnBillingChoice,
  WorkerAgentTurnChatRoutingSchema,
  type CoreChatTurnBillingSource,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { botChatOwner } from '../bots/bot-chat-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import {
  isServiceBusy,
  SERVICE_BUSY_SEND_MESSAGE,
} from './service-overload-repeat';

type PayerChoice = Pick<
  ChatSendMessageRequest,
  'aiCreditsRouting' | 'subscriptionBillingOverride'
>;
export type StatedPayer = PayerChoice & Pick<ChatSendMessageRequest, 'billing'>;

const PAID_ROUTES: ReadonlySet<CoreChatTurnBillingSource> = new Set([
  'ai_credits',
  'account_proxy',
  'model_gateway',
]);

export const BOT_CHAT_PAYER_UNREAD =
  "Who pays for this Bot's chat couldn't be read. Nothing was sent.";

type PaidBotChat = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'automationDispatch'
>;

export async function botChatPayer(
  chat: PaidBotChat,
  agent: 'claude' | 'codex',
  model: string,
  chosen: PayerChoice,
): Promise<CoreChatTurnBillingSource> {
  const { projectId, worktreeId, chatId, automationDispatch } = chat;
  const executionContext =
    automationDispatch?.executionContext ??
    (isBotProjectId(projectId)
      ? serializeWorkspaceContext(await botChatOwner(chat))
      : undefined);
  const { chatTurnPayer } = await import('./electron-daemon-owner');
  return chatTurnPayer(agent, model, {
    projectId,
    worktreeId,
    chatId,
    ...(executionContext !== undefined && { executionContext }),
    chatRouting: WorkerAgentTurnChatRoutingSchema.safeParse(
      chosen.aiCreditsRouting,
    ).data,
    subscriptionBillingOverride: chosen.subscriptionBillingOverride,
  });
}

export async function appNamedPayer(
  chat: PaidBotChat,
  agent: 'claude' | 'codex',
  model: string,
  chosen: PayerChoice,
): Promise<StatedPayer> {
  const choice = chatTurnBillingChoice(chosen, Date.now());
  if (!choice) return {};
  try {
    const displayed = await botChatPayer(chat, agent, model, chosen);
    return PAID_ROUTES.has(displayed)
      ? { ...chosen, billing: { from: 'composer', displayed, choice } }
      : {};
  } catch (error) {
    const { executionContext = 'personal' } = chat.automationDispatch ?? {};
    if (executionContext !== 'personal')
      throw new MessageRefusedBeforeSaveError(
        isServiceBusy(error)
          ? SERVICE_BUSY_SEND_MESSAGE
          : BOT_CHAT_PAYER_UNREAD,
      );
    logMainProcessWarn(
      `[chat] Couldn't read who pays for a message to chat ${chat.chatId}, so only the person's own sign-in may`,
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return {};
  }
}
