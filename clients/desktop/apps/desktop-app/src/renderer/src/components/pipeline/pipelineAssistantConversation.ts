import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { consumePipelineAssistantNewChatRequest } from '@/lib/pipelineAssistantEvents';
import { workflowEditKey } from '@/lib/workflows/edit-target';
import {
  shownWorkflowScopeIdForItem,
  workflowEditAssistantItemKey,
  type PipelineAssistantTarget,
} from './pipelineAssistantScope';

/**
 * Picks the chat the loaded Pipeline Assistant opens on in its scope. An
 * explicit new-workflow draft asks for a fresh starter chat, which only an
 * edit view (`inEditView`) takes, and only while the item it asked for is
 * shown: an untouched starter tab is reused, and a tab holding a conversation,
 * a draft or staged context stays while the new chat opens beside it.
 * Revisiting a saved workflow restores its active conversation (CAN-8244).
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
