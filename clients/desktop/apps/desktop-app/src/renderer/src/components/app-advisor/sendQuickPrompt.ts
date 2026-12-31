import type { AppAdvisorWindowCommand } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { loadChatMessageListModule } from '@/components/chat/chatMessageListChunk';
import { followsLocalSend } from '@/stores/chat/local-refusal';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

type SendQuickPromptCommand = Extract<
  AppAdvisorWindowCommand,
  { type: 'send_quick_prompt' }
>;

export async function sendQuickPrompt(
  command: SendQuickPromptCommand,
): Promise<void> {
  await loadChatMessageListModule().catch((error: unknown): void => {
    reportClientAppError(error);
  });
  if (!followsLocalSend(command.promptOwner)) return;
  await useStandaloneChatStore.getState().createWorkEntryChatWithMessage({
    chatId: command.chatId,
    entryId: command.entryId,
    removeEntryOnFailure: command.removeEntryOnFailure,
    replaceActiveEmpty: command.replaceActiveEmpty,
    title: command.title,
    message: command.text,
    config: {
      model: command.model,
      planMode: command.planMode,
      fileReferences: command.fileReferences,
      modelConfig: command.modelConfig,
      thinkingLevel: command.thinkingLevel,
      providerType: command.providerType,
      pluginSelections: command.pluginSelections,
      ...(command.approvalMode ? { approvalMode: command.approvalMode } : {}),
    },
    sendOptions: {
      localAccountEpoch: command.promptOwner,
      asDraft: command.signedInAs !== undefined,
      initiationSource: command.initiationSource,
      automationName: command.automationName,
      userMessageId: command.userMessageId,
      planMode: command.planMode,
      ...(command.packageOverlay
        ? { packageOverlay: command.packageOverlay }
        : {}),
    },
  });
}
