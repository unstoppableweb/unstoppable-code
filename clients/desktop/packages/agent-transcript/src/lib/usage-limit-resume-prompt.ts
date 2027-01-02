import type {
  ChatAttachmentPromptContext,
  FileReference,
  PersistedChatBlock,
  PersistedChatMessage,
} from '../types';

export const USAGE_LIMIT_RESUME_CONTINUE_PROMPT = 'Continue';

export interface UsageLimitResumePrompt {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  resendsUserMessage: boolean;
}

export function isAgentActivityBlock(block: PersistedChatBlock): boolean {
  return (
    block.type === 'image' ||
    block.type === 'thinking' ||
    block.type === 'tool_use' ||
    block.type === 'tool_result' ||
    block.type === 'codex_agent_call'
  );
}

export function messageHasAgentActivity(
  message: PersistedChatMessage,
): boolean {
  if (message.role === 'user') {
    return false;
  }
  return message.blocks.some((block) => {
    if (block.type === 'text') {
      return message.role === 'assistant' && block.text.trim().length > 0;
    }
    return isAgentActivityBlock(block);
  });
}

export function transcriptHasAgentActivity(
  messages: readonly PersistedChatMessage[],
): boolean {
  return messages.some(messageHasAgentActivity);
}

function extractUserMessagePayload(
  message: PersistedChatMessage,
): Omit<UsageLimitResumePrompt, 'resendsUserMessage'> | null {
  const text = message.blocks
    .filter(
      (block): block is Extract<PersistedChatBlock, { type: 'text' }> =>
        block.type === 'text',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (text.length === 0) {
    return null;
  }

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

function lastUserMessageIndex(
  messages: readonly PersistedChatMessage[],
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index;
  }
  return -1;
}

export function isLatestUserMessageHidden(
  messages: readonly PersistedChatMessage[],
): boolean {
  return messages[lastUserMessageIndex(messages)]?.hidden === true;
}

export function computeUsageLimitResumePrompt(
  messages: readonly PersistedChatMessage[],
): UsageLimitResumePrompt {
  const fallback: UsageLimitResumePrompt = {
    text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
    resendsUserMessage: false,
  };

  const lastUserIndex = lastUserMessageIndex(messages);
  if (lastUserIndex < 0 || messages[lastUserIndex]?.hidden === true) {
    return fallback;
  }

  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message && messageHasAgentActivity(message)) {
      return fallback;
    }
  }

  const payload = extractUserMessagePayload(messages[lastUserIndex]);
  if (!payload) {
    return fallback;
  }
  return { ...payload, resendsUserMessage: true };
}

interface FailureNoticeBlockLike {
  readonly type: string;
  readonly text?: unknown;
}

export function isCurrentFailureNotice(
  messages: readonly { readonly blocks: readonly FailureNoticeBlockLike[] }[],
  sourceText: string | undefined,
  correlationId: string | null | undefined,
): boolean {
  const lastMessage = messages[messages.length - 1];
  if (!lastMessage) {
    return false;
  }
  return lastMessage.blocks.some((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') {
      return false;
    }
    if (sourceText !== undefined) {
      return block.text === sourceText;
    }
    return (
      correlationId !== undefined &&
      correlationId !== null &&
      block.text.includes(correlationId)
    );
  });
}
