import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type {
  ChatUpdatePluginsRequest,
  ChatUpdatePluginsResponse,
} from '@canopy/desktop-shared/types';
import { pairedComputerUnavailable } from '@/stores/chat/paired-computer/translate';
import { chatBackendFor } from '@/stores/chat/backend';
import { useChatStore } from '@/stores/chatStore';

function knownChatPlugins({
  projectId,
  worktreeId,
  chatId,
}: ChatUpdatePluginsRequest): NonNullable<
  ChatUpdatePluginsRequest['basedOnChatPlugins']
> {
  const tab = useChatStore
    .getState()
    .worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
      ({ id }) => id === chatId,
    );
  return tab
    ? {
        pluginSelections: tab.pluginSelections,
        disabledGlobalPluginSelections: tab.disabledGlobalPluginSelections,
        deferredToolsAllowed: tab.deferredToolsAllowed,
      }
    : {};
}

export function saveChatPluginSelections(
  req: ChatUpdatePluginsRequest,
): Promise<ChatUpdatePluginsResponse> {
  if ([req.projectId, req.worktreeId, req.chatId].some(isPairedComputerId))
    return Promise.reject(pairedComputerUnavailable('Plugin selections'));
  return chatBackendFor(req).chat.updatePlugins({
    basedOnChatPlugins: knownChatPlugins(req),
    ...req,
  });
}
