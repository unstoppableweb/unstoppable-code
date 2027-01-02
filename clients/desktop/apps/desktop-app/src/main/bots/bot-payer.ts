import { CREDITS_CANNOT_PAY_MESSAGE } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { HostedTurnField } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { chatUnreadWhileBusy } from '../lib/chat-send-refusals';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const BOT_BILLING_CHOICE_DAMAGED =
  "This message wasn't sent, because the billing choice saved with this chat is damaged. Choose who pays for this chat again, or start a new chat with this Bot.";

export const BOT_PAYER_REFUSALS = {
  damaged: BOT_BILLING_CHOICE_DAMAGED,
  credits_cannot_pay: CREDITS_CANNOT_PAY_MESSAGE,
} as const;

type BotChat = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>;
type PayerChoice = Pick<
  ChatSendMessageRequest,
  'aiCreditsRouting' | 'subscriptionBillingOverride'
>;

export async function storedPayerChoice({
  projectId,
  worktreeId,
  chatId,
}: BotChat): Promise<PayerChoice | 'unread' | 'unanswered' | 'damaged'> {
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(
    { projectId, worktreeId, chatId },
    { includeBillingChoice: true },
  );
  if (read.status === 'missing') return {};
  if (read.status === 'unread' && read.busy) throw chatUnreadWhileBusy();
  if (read.status === 'unread') return 'unread';
  const { stored, answered, unreadable } = read;
  const gap = (
    field: HostedTurnField,
  ): 'unanswered' | 'damaged' | undefined => {
    if (unreadable.includes(field)) return 'damaged';
    return answered.includes(field) ? undefined : 'unanswered';
  };
  const override = gap('subscriptionBillingOverride');
  if (override) return override;
  if (stored.subscriptionBillingOverride === true)
    return { subscriptionBillingOverride: true };
  return (
    gap('aiCreditsRouting') ?? { aiCreditsRouting: stored.aiCreditsRouting }
  );
}

export async function botPayer(
  agent: 'claude' | 'codex',
  chat: BotChat & { readonly workOwner?: WorkOwner },
  model: string,
): Promise<'core-daemon' | 'app' | keyof typeof BOT_PAYER_REFUSALS> {
  const stored = await storedPayerChoice(chat).catch(() => 'unread' as const);
  if (stored === 'unread' || stored === 'unanswered') return 'app';
  if (stored === 'damaged')
    return resolveGatewayModelEntry(model)?.origin === 'org-gateway'
      ? 'app'
      : 'damaged';
  const { projectId, worktreeId, chatId, workOwner } = chat;
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const read = (): ReturnType<typeof unservedTurnBilling> =>
    unservedTurnBilling(
      agent,
      {
        projectId,
        worktreeId,
        chatId,
        ...stored,
        ...(workOwner && { workOwner }),
      },
      model,
    );
  try {
    const unserved = await read().catch(read);
    if (unserved === 'credits_cannot_pay') return unserved;
    return unserved === undefined ? 'core-daemon' : 'app';
  } catch (error) {
    logMainProcessWarn(
      `[bots] Couldn't check who pays for a message to chat ${chatId}, so it stays in the app`,
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return 'app';
  }
}
