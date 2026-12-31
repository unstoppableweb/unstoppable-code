import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { isChatTabFieldRead } from '../canopy-runtime/daemon-chat-tab-fields';

export async function readMainHostedReloadTab(scope: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<PersistedChatTab | null> {
  const { readChatTabsFile, withMainHostedChatReads } =
    await import('../lib/chat-tabs-reader');
  const { tabs } = await withMainHostedChatReads(scope, () =>
    readChatTabsFile(scope.projectId, scope.worktreeId),
  );
  return tabs.find((tab) => tab.id === scope.chatId) ?? null;
}

export async function canReloadMainHostedTools(
  scope: Parameters<typeof readMainHostedReloadTab>[0],
): Promise<boolean> {
  const tab = await readMainHostedReloadTab(scope).catch(() => null);
  return tab !== null && isChatTabFieldRead(tab, 'pluginSelections');
}

export function hasToolsOff(tab: PersistedChatTab): boolean {
  return (
    isChatTabFieldRead(tab, 'deferredToolsAllowed') &&
    tab.deferredToolsAllowed === false
  );
}

export async function takesMoreMainHostedTools(
  scope: Parameters<typeof readMainHostedReloadTab>[0],
): Promise<boolean> {
  const tab = await readMainHostedReloadTab(scope).catch(() => null);
  return (
    tab !== null &&
    isChatTabFieldRead(tab, 'pluginSelections') &&
    !hasToolsOff(tab)
  );
}
