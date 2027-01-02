import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { AuthorizationFactsReadOptions } from '../canopy-runtime/daemon-chat-authorization-facts-route';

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
