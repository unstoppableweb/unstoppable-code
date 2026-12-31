import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  chatTurnBillingChoice,
  WorkerAgentTurnChatRoutingSchema,
  type CoreChatTurnBillingSource,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { carriesOnlyWireFields } from './chat-send-wire-fields';

type AnsweredTab = Pick<
  PersistedChatTab,
  'providerType' | 'executionHarness' | 'model' | 'executionContext'
>;

function withStatedPayer(
  message: ChatSendMessageRequest,
  displayed: CoreChatTurnBillingSource,
): ChatSendMessageRequest {
  const choice = chatTurnBillingChoice(message, Date.now());
  return choice
    ? { ...message, billing: { from: 'composer', displayed, choice } }
    : message;
}

export function withoutAnswerPayer(
  message: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const {
    billing: _billing,
    aiCreditsRouting: _credits,
    subscriptionBillingOverride: _subscription,
    ...plain
  } = message;
  void _billing;
  void _credits;
  void _subscription;
  return plain;
}

export async function answerOnPickedRoute(
  message: ChatSendMessageRequest,
  mayStayInApp: boolean,
): Promise<ChatSendMessageRequest | 'main' | undefined> {
  if (mayStayInApp && !carriesOnlyWireFields(withoutAnswerPayer(message)))
    return undefined;
  const [
    { withStoredSendSettings },
    { takeRouteNote },
    { resolveChatSendRoute },
  ] = await Promise.all([
    import('../lib/stored-send-settings'),
    import('../lib/chat-send-refusals'),
    import('./daemon-chat-messaging-route'),
  ]);
  const routed = await withStoredSendSettings(
    withStatedPayer(message, 'pending'),
  );
  if (resolveChatSendRoute()(routed) === 'daemon') return routed;
  const keptBy = takeRouteNote(message)?.picked?.keptBy;
  return keptBy === 'service_uses_own_login' || keptBy === 'service_kind_unread'
    ? 'main'
    : undefined;
}

export function answerNotCarried(
  message: ChatSendMessageRequest,
): CanopyOperationError | undefined {
  if (carriesOnlyWireFields(withoutAnswerPayer(message))) return undefined;
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "Your answer was not sent, because it can't use this chat's plugins or interface yet. Change them, then answer again.",
    details: { reason: 'host_state_unwired', effects: 'none' },
    retry: { kind: 'never' },
  });
}

async function defaultFor(
  projectId: string,
  provider: PersistedChatTab['providerType'],
): Promise<Pick<AnsweredTab, 'providerType' | 'model'>> {
  const { answerDaemonModelDefault } = await import('./daemon-model-default');
  const { selection } = await answerDaemonModelDefault({
    kind: 'owner.model.default',
    workspaceId: projectId,
    anyProvider: true,
    ...(provider && { provider }),
  });
  return { providerType: selection?.provider, model: selection?.model };
}

async function payerOf(
  message: ChatSendMessageRequest,
  tab: AnsweredTab,
): Promise<CoreChatTurnBillingSource> {
  const { projectId, worktreeId, chatId } = message;
  try {
    const { providerType, model } = tab.model
      ? {
          providerType: tab.executionHarness ?? tab.providerType,
          model: tab.model,
        }
      : await defaultFor(projectId, tab.providerType);
    if (!model || (providerType !== 'claude' && providerType !== 'codex'))
      return 'pending';
    const { chatTurnPayer } = await import('./electron-daemon-owner');
    return await chatTurnPayer(providerType, model, {
      projectId,
      worktreeId,
      chatId,
      executionContext: tab.executionContext,
      chatRouting: WorkerAgentTurnChatRoutingSchema.safeParse(
        message.aiCreditsRouting,
      ).data,
      subscriptionBillingOverride: message.subscriptionBillingOverride,
    });
  } catch (error) {
    logMainProcessWarn(
      `[chat-question] Could not check who pays for the answer in chat ${chatId}`,
      error,
    );
    return 'pending';
  }
}

export async function withAnswerPayer(
  message: ChatSendMessageRequest,
  tab: AnsweredTab,
): Promise<ChatSendMessageRequest> {
  return withStatedPayer(message, await payerOf(message, tab));
}
