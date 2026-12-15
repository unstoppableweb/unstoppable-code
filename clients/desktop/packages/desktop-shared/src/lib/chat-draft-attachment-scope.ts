export const CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX = 'draft-';
const MAX_SCOPE_LENGTH = 255;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export function encodeChatDraftAttachmentScope(chatId: unknown): string | null {
  if (
    typeof chatId !== 'string' ||
    !/^[a-z0-9]/.test(chatId) ||
    /[^a-z0-9-]/.test(chatId) ||
    WINDOWS_DEVICE_NAME.test(chatId) ||
    chatId.length + CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX.length > MAX_SCOPE_LENGTH
  )
    return null;
  return `${CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX}${chatId}`;
}

export function parseChatDraftAttachmentScope(scope: unknown): string | null {
  if (
    typeof scope !== 'string' ||
    !scope.startsWith(CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX)
  )
    return null;
  const chatId = scope.slice(CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX.length);
  return encodeChatDraftAttachmentScope(chatId) === scope ? chatId : null;
}
