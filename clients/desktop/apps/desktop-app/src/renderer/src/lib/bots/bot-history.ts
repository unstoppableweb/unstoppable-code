import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type {
  AgentProviderType,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { getProviderLabel } from '@/lib/providerLabels';

export const BOT_HISTORY_SEARCH_PLACEHOLDER = "Search this Bot's history";

export function botHistorySearchProjectId(
  projectId: string,
  botsEnabled: boolean,
): string | null {
  return botsEnabled && isBotProjectId(projectId) ? projectId : null;
}

type LineageTab = Pick<PersistedChatTab, 'id' | 'role' | 'forkedFrom'>;

export function earlierPrimaryProvider(
  worktreeChats: Readonly<
    Record<string, { readonly tabs: readonly LineageTab[] } | undefined>
  >,
  tabId: string,
): AgentProviderType | null {
  for (const [key, chat] of Object.entries(worktreeChats)) {
    const separator = key.indexOf('/');
    const projectId = key.slice(0, separator);
    const worktreeId = key.slice(separator + 1);
    if (
      chat === undefined ||
      worktreeId !== BOT_PRIMARY_SCOPE_ID ||
      !isBotProjectId(projectId) ||
      !chat.tabs.some((tab) => tab.id === tabId)
    )
      continue;
    const byId = new Map(chat.tabs.map((tab) => [tab.id, tab]));
    const seen = new Set<string>();
    let current = chat.tabs.find((tab) => tab.role === 'primary');
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      const from = current.forkedFrom;
      if (
        from?.continuedFromProvider === undefined ||
        from.projectId !== projectId ||
        from.worktreeId !== worktreeId
      )
        return null;
      if (from.chatId === tabId) return from.continuedFromProvider;
      current = byId.get(from.chatId);
    }
    return null;
  }
  return null;
}

export function earlierPrimaryLabel(provider: AgentProviderType): string {
  return `Earlier Primary · ${getProviderLabel(provider)}`;
}
