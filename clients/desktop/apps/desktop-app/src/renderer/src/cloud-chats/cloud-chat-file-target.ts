import { createContext } from 'react';
import type { CloudChatUploadTarget } from '@canopy/desktop-shared/types';
import { webCoreLocalId } from '@/lib/chat-authority';
import { webCoreChatId } from '@/stores/chat/web-core';
import { bareScope, qualifiedId } from '@/stores/chat/web-core/translate';

export const CloudChatFileTargetContext =
  createContext<CloudChatUploadTarget | null>(null);

export function cloudChatFileTarget(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  } | null,
): CloudChatUploadTarget | null {
  if (target === null || webCoreLocalId(target.worktreeId) === null)
    return null;
  const chatId = webCoreChatId(target.chatId);
  return chatId === null
    ? null
    : { key: qualifiedId(chatId), ...bareScope(target) };
}
