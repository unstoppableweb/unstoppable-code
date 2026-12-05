import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { consumePipelineAssistantNewChatRequest } from '@/lib/pipelineAssistantEvents';
import { workflowEditKey } from '@/lib/workflows/edit-target';
import {
  ensureLibraryAssistantTarget,
  pipelineAssistantChatKey,
  shownWorkflowScopeIdForItem,
  workflowEditAssistantItemKey,
  type PipelineAssistantTarget,
} from './pipelineAssistantScope';

/**
 * Whether the Library drawer's assistant already holds a conversation: a chat
 * tab with at least one message. The drawer opens by default only then, so an
 * empty assistant stays out of the way until the user opens it (CAN-3980).
 */
export async function pipelineAssistantHasConversation(
  pluginSelections?: ChatTabPluginSelections,
): Promise<boolean> {
  const target = await ensureLibraryAssistantTarget();
  const store = useChatStore.getState();
  await store.loadTabsForTarget(
    target.projectId,
    target.worktreeId,
    pluginSelections ? { pluginSelections } : undefined,
  );
  const chat =
    useChatStore.getState().worktreeChats[
      pipelineAssistantChatKey(target.worktreeId)
    ];
  return (chat?.tabs ?? []).some(
    (tab) => tab.kind !== 'file' && tab.messages.length > 0,
  );
}

/**
 * Picks the chat the loaded Pipeline Assistant opens on in its scope. A new
 * workflow, or an opened saved one, asks for its own chat (CAN-4319), which
 * only an edit view (`inEditView`) takes, and only while the item it asked
 * for is shown, so its conversation starts empty with the starters: an
 * untouched starter tab is reused, and a tab holding a conversation, a draft
 * or staged context stays while the new chat opens beside it. Otherwise the
 * assistant keeps the chat it had, or gets one.
 */
export function openPipelineAssistantChat(
  inEditView: boolean,
  target: PipelineAssistantTarget,
): void {
  const store = useChatStore.getState();
  const shown = useNavigationStore.getState().workflowEdit;
  // Only the shown item's own scope takes its request: an edit view still
  // holding the previous item's scope leaves it pending for the next one.
  const ownScope =
    shown !== undefined &&
    shownWorkflowScopeIdForItem(workflowEditAssistantItemKey(shown)) ===
      target.worktreeId;
  if (
    inEditView &&
    ownScope &&
    consumePipelineAssistantNewChatRequest(workflowEditKey(shown))
  ) {
    store.createTab({ ...target, replaceActiveEmpty: true });
    return;
  }
  void store.ensureWorktreeHasChatTab(target);
}
