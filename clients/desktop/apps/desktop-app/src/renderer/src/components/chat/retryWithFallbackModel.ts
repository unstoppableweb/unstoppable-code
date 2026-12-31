import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { newComposerMessageId } from '@/stores/chat/ids';
import { localSendOwner, ownsLocalSend } from '@/stores/chat/local-send-owner';
import { useChatStore, type ChatMessage } from '@/stores/chatStore';
import type { ResolvedChat } from './resolve-chat-target';

export async function retryWithFallbackModel(
  fallbackModel: string,
  target: ResolvedChat['target'],
  messages: ChatMessage[],
): Promise<void> {
  const localAccountEpoch = localSendOwner(target.projectId);
  const switched = await useChatStore
    .getState()
    .setModelAndWait(fallbackModel, target, undefined, undefined, {
      isStillWanted: () => ownsLocalSend(localAccountEpoch),
    });
  if (
    !switched ||
    !ownsLocalSend(localAccountEpoch) ||
    isPairedComputerId(target.projectId)
  )
    return;
  const prompt = computeUsageLimitResumePrompt(messages);
  await useChatStore
    .getState()
    .sendMessage(
      prompt.text,
      prompt.fileReferences,
      target,
      prompt.inputMode ?? 'typed',
      {
        localAccountEpoch,
        userMessageId: newComposerMessageId(
          `${FAILED_TURN_RETRY_PREFIX}-${crypto.randomUUID()}`,
        ),
        ...(prompt.attachmentPaths?.length
          ? { attachmentPaths: prompt.attachmentPaths }
          : {}),
        ...(prompt.attachmentPromptContexts?.length
          ? {
              attachmentPromptContexts: prompt.attachmentPromptContexts,
            }
          : {}),
      },
    );
}
