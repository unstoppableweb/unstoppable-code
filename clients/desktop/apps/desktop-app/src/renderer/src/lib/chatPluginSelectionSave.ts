import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type {
  ChatUpdatePluginsRequest,
  ChatUpdatePluginsResponse,
} from '@canopy/desktop-shared/types';
import { pairedComputerUnavailable } from '@/stores/chat/paired-computer/translate';

/**
 * Saves a chat's plugin selections through this computer's main, the one
 * way the renderer's plugin edits reach `chat:update-plugins` (CAN-8345).
 *
 * A paired computer's chat is refused here, before any IPC. Its plugin
 * editing stays closed until it can pick from that computer's own catalog
 * (CAN-8379), and this computer's main refuses its ids too.
 */
export function saveChatPluginSelections(
  req: ChatUpdatePluginsRequest,
): Promise<ChatUpdatePluginsResponse> {
  if ([req.projectId, req.worktreeId, req.chatId].some(isPairedComputerId))
    return Promise.reject(pairedComputerUnavailable('Plugin selections'));
  return window.api.chat.updatePlugins(req);
}
