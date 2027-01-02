import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  BOT_BILLING_CHOICE_DAMAGED,
  storedPayerChoice,
} from '../bots/bot-payer';
import {
  appNamedPayer,
  BOT_CHAT_PAYER_UNREAD,
  type StatedPayer,
} from '../canopy-runtime/app-named-payer';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import { saysServiceBusy } from '../lib/chat-send-refusals';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import type { BotTurnSelection } from './bot-turn-selection';

function paidAgentOf({
  providerType,
  executionHarness,
}: BotTurnSelection): 'claude' | 'codex' | undefined {
  return providerType !== 'ollama' &&
    (executionHarness === 'claude' || executionHarness === 'codex')
    ? executionHarness
    : undefined;
}

export async function botTurnPayer(
  request: ChatSendMessageRequest,
  selection: BotTurnSelection,
  fromWindow: boolean,
  typed: boolean,
): Promise<StatedPayer> {
  const agent = paidAgentOf(selection);
  if (!agent) return {};
  const { billing, aiCreditsRouting, subscriptionBillingOverride } = request;
  if (fromWindow && typed && !billing) return {};
  if (fromWindow && billing)
    return {
      billing,
      ...(aiCreditsRouting && { aiCreditsRouting }),
      ...(subscriptionBillingOverride && { subscriptionBillingOverride }),
    };
  const stored = await storedPayerChoice(request).catch(
    (error: unknown): 'busy' | 'unread' =>
      saysServiceBusy(error) ? 'busy' : 'unread',
  );
  if (typeof stored !== 'string')
    return appNamedPayer(request, agent, selection.model, stored);
  const { executionContext = 'personal' } = request.automationDispatch ?? {};
  if (executionContext !== 'personal')
    throw new MessageRefusedBeforeSaveError(
      stored === 'busy'
        ? SERVICE_BUSY_SEND_MESSAGE
        : stored === 'damaged'
          ? BOT_BILLING_CHOICE_DAMAGED
          : BOT_CHAT_PAYER_UNREAD,
    );
  return {};
}
