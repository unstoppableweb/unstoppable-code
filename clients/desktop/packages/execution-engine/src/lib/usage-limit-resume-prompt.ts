import type { UsageLimitedChatItem } from '../execution-types';
import {
  computeUsageLimitResumePrompt,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';

export {
  computeUsageLimitResumePrompt,
  isAgentActivityBlock,
  isLatestUserMessageHidden,
  messageHasAgentActivity,
  transcriptHasAgentActivity,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
  type UsageLimitResumePrompt,
} from '@canopy/agent-transcript';

export function describeUsageLimitResumePromptKind(
  messages: readonly PersistedChatMessage[] | undefined,
): UsageLimitedChatItem['resumePromptKind'] {
  if (
    !messages?.some(
      (message) =>
        message.role === 'user' &&
        (message.blocks.length === 0 ||
          !message.blocks.every((block) => block.type === 'tool_result')),
    )
  )
    return undefined;
  return computeUsageLimitResumePrompt(messages).resendsUserMessage
    ? 'resend_user_message'
    : 'continue';
}
