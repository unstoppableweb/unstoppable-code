import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { AuthorizationFactsReadOptions } from '../canopy-runtime/daemon-chat-authorization-facts-route';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';

export type ChatAuthorizationFacts = Pick<
  PersistedChatTab,
  | 'model'
  | 'executionContext'
  | 'pluginSelections'
  | 'disabledGlobalPluginSelections'
  | 'inheritedPluginDefaultsVersion'
>;

export async function readChatAuthorizationFacts(
  projectId: string,
  worktreeId: string,
  chatId: string,
  options?: AuthorizationFactsReadOptions,
): Promise<ChatAuthorizationFacts | undefined> {
  if (isChatStateConstructionAdmitted())
    return (await readChatTabsFile(projectId, worktreeId)).tabs.find(
      ({ id }) => id === chatId,
    );
  const { readChatAuthorizationFactsOnDaemon } =
    await import('../canopy-runtime/daemon-chat-authorization-facts-route');
  const facts = await readChatAuthorizationFactsOnDaemon(
    projectId,
    worktreeId,
    chatId,
    options,
  );
  return facts ?? undefined;
}
