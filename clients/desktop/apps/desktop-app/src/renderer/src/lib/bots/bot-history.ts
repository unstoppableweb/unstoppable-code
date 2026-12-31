/**
 * A Bot's history in the desktop UI (BOTS-24, 07-primary-chat.md › History
 * search and Handoff): which project the Search history entries narrow the
 * search to, and which chats of a Bot read "Earlier Primary · <harness>".
 */
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type {
  AgentProviderType,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { getProviderLabel } from '@/lib/providerLabels';

/** The search field's placeholder while it searches one Bot's history. */
export const BOT_HISTORY_SEARCH_PLACEHOLDER = "Search this Bot's history";

/**
 * The project a Search history entry narrows the search to: the Bot project
 * of the surface the person clicked, while Bots is on. `null` hides the
 * entry. Never taken from a model or from the query.
 */
export function botHistorySearchProjectId(
  projectId: string,
  botsEnabled: boolean,
): string | null {
  return botsEnabled && isBotProjectId(projectId) ? projectId : null;
}

type LineageTab = Pick<PersistedChatTab, 'id' | 'role' | 'forkedFrom'>;

/**
 * The harness a former Primary ran on, or `null` when `tabId` is not one.
 * A handoff forks the Primary into a chat that records the harness it was
 * continued from, and only a handoff makes a chat the Primary. So walking
 * back from the current Primary through those handoff forks visits exactly
 * the earlier Primaries; an ordinary continue of another chat is never on
 * that path. A closed (archived) link ends the walk.
 */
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

/** The label a former Primary's tab shows, for example `Earlier Primary · Claude`. */
export function earlierPrimaryLabel(provider: AgentProviderType): string {
  return `Earlier Primary · ${getProviderLabel(provider)}`;
}
