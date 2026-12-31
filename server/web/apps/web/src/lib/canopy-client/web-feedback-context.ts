import type { FeedbackReportContext } from '@canopy/protocol/feedback-report';

type WebFeedbackChatContext = Pick<
  FeedbackReportContext,
  'chatId' | 'workspaceId' | 'provider' | 'model'
>;

let current: WebFeedbackChatContext | undefined;

export function registerWebFeedbackChatContext(
  context: WebFeedbackChatContext,
): () => void {
  const snapshot: WebFeedbackChatContext = {
    ...(context.chatId ? { chatId: context.chatId } : {}),
    ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
    ...(context.provider ? { provider: context.provider } : {}),
    ...(context.model ? { model: context.model } : {}),
  };
  current = snapshot;
  return () => {
    if (current === snapshot) current = undefined;
  };
}

export function readWebFeedbackChatContext(): WebFeedbackChatContext {
  return { ...current };
}
