import { USAGE_LIMIT_RESUME_CONTINUE_PROMPT } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import type {
  ChatAttachmentPromptContext,
  EmptyCompletionRecovery,
  FileReference,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';

export const EMPTY_COMPLETION_RESUME_PROMPT =
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT;

export interface EmptyCompletionRetryPrompt {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
}

export interface EmptyCompletionRecoveryView {
  turnUserMessageId: string;
  repeatsToolActivity: boolean;
  canRetryPrompt: boolean;
}

function indexOfTurnUserMessage(
  messages: readonly PersistedChatMessage[],
  turnUserMessageId: string,
): number {
  return messages.findIndex(
    (message) => message.id === turnUserMessageId && message.role === 'user',
  );
}

export function buildEmptyCompletionRetryPrompt(
  messages: readonly PersistedChatMessage[],
  turnUserMessageId: string,
): EmptyCompletionRetryPrompt | null {
  const index = indexOfTurnUserMessage(messages, turnUserMessageId);
  if (index < 0) return null;
  const message = messages[index];
  if (!message) return null;

  const text = message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((part) => part.length > 0)
    .join('\n')
    .trim();
  if (text.length === 0) return null;

  const fileReferences = message.blocks.flatMap((block) =>
    block.type === 'file_references' ? block.references : [],
  );

  return {
    text,
    ...(fileReferences.length > 0 ? { fileReferences } : {}),
    ...(message.attachmentPaths?.length
      ? { attachmentPaths: message.attachmentPaths }
      : {}),
    ...(message.attachmentPromptContexts?.length
      ? { attachmentPromptContexts: message.attachmentPromptContexts }
      : {}),
    ...(message.inputMode ? { inputMode: message.inputMode } : {}),
  };
}

export function emptyCompletionTurnRanTools(
  messages: readonly PersistedChatMessage[],
  turnUserMessageId: string,
): boolean {
  const index = indexOfTurnUserMessage(messages, turnUserMessageId);
  if (index < 0) return false;
  return messages
    .slice(index + 1)
    .some(
      (message) =>
        message.role !== 'user' &&
        message.blocks.some(
          (block) =>
            block.type === 'tool_use' || block.type === 'codex_agent_call',
        ),
    );
}

export function computeEmptyCompletionRecoveryView(
  recovery: EmptyCompletionRecovery | undefined,
  messages: readonly PersistedChatMessage[],
): EmptyCompletionRecoveryView | undefined {
  if (!recovery) return undefined;
  return {
    turnUserMessageId: recovery.turnUserMessageId,
    repeatsToolActivity: emptyCompletionTurnRanTools(
      messages,
      recovery.turnUserMessageId,
    ),
    canRetryPrompt:
      buildEmptyCompletionRetryPrompt(messages, recovery.turnUserMessageId) !==
      null,
  };
}
