import type { ChatMessage } from '@/stores/chat/types';

function isLegacySetupAnnotationOnly(message: ChatMessage): boolean {
  return (
    message.role === 'system' &&
    message.blocks.length > 0 &&
    message.blocks.every((block) => block.type === 'pending_setup_info')
  );
}

export function omitLegacySetupAnnotations(
  messages: ChatMessage[],
): ChatMessage[] {
  if (!messages.some(isLegacySetupAnnotationOnly)) return messages;
  return messages.filter((message) => !isLegacySetupAnnotationOnly(message));
}
