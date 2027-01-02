import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import type { ChatBadgeKeys } from './chatBadgeKeys';

export function useChatBadgeKeys(): ChatBadgeKeys {
  return useChatSidebarStore((state) => state.badgeKeys);
}
