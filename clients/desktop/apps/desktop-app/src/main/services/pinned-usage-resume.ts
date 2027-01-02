import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_PINNED_RESUME_MESSAGES,
  pinnedResumeRefusalSaying,
  type CoreChatPinnedResumeRefusal,
} from '@canopy/protocol/canopy-core';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import { isAiCreditsChosenOverAccountProxy } from '../agents/ai-credits-routing';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import {
  isServiceBusy,
  SERVICE_BUSY_SEND_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';

export const {
  billing_pinned_connection_unavailable: PINNED_RESUME_UNAVAILABLE,
  billing_pinned_connection_ai_credits: PINNED_RESUME_AI_CREDITS,
  billing_pinned_connection_own_login: PINNED_RESUME_NATIVE_SIGN_IN,
  billing_pinned_connection_elsewhere: PINNED_RESUME_PINNED_ELSEWHERE,
  billing_pinned_connection_unserved: ACCOUNT_PROXY_RESUME_UNSERVED,
} = CORE_CHAT_PINNED_RESUME_MESSAGES;

export function isPinnedResumeReason(message: string): boolean {
  return pinnedResumeRefusalSaying(message) !== undefined;
}

export function pinnedResumeRefusalCode(
  message: string,
): CoreChatPinnedResumeRefusal {
  return (
    pinnedResumeRefusalSaying(message) ??
    'billing_pinned_connection_unavailable'
  );
}

type PinnedResumeSend = Pick<
  ChatSendMessageRequest,
  | 'projectId'
  | 'worktreeId'
  | 'chatId'
  | 'providerType'
  | 'model'
  | 'aiCreditsRouting'
  | 'subscriptionBillingOverride'
>;

export async function pinnedResumeRefusal(
  send: PinnedResumeSend,
  connectionId: string,
): Promise<string | undefined> {
  const harness = send.providerType;
  if (harness !== 'claude' && harness !== 'codex')
    return PINNED_RESUME_UNAVAILABLE;
  const { projectId, worktreeId, chatId } = send;
  let reachable: boolean;
  try {
    reachable = await previewAccountProxySessionRoute({
      harness,
      model: send.model,
      requiredConnectionId: connectionId,
      resolveWorkOwner: () =>
        resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId,
          worktreeId,
          chatId,
        }),
      sessionId: buildChatSessionKey(projectId, worktreeId, chatId),
    });
  } catch (error) {
    if (isServiceBusy(error)) return SERVICE_BUSY_SEND_MESSAGE;
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('This chat now uses your Claude login'))
      return PINNED_RESUME_NATIVE_SIGN_IN;
    if (
      message.startsWith('This chat is pinned to ') &&
      message.includes(' on another account proxy.')
    )
      return PINNED_RESUME_PINNED_ELSEWHERE;
    return PINNED_RESUME_UNAVAILABLE;
  }
  if (
    isAiCreditsChosenOverAccountProxy(
      send.aiCreditsRouting,
      send.subscriptionBillingOverride,
    )
  )
    return PINNED_RESUME_AI_CREDITS;
  return reachable ? undefined : PINNED_RESUME_UNAVAILABLE;
}
