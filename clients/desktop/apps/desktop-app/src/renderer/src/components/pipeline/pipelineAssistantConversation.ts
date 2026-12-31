import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { consumePipelineAssistantNewChatRequest } from '@/lib/pipelineAssistantEvents';
import { workflowEditKey } from '@/lib/workflows/edit-target';
import {
  shownWorkflowScopeIdForItem,
  workflowEditAssistantItemKey,
  type PipelineAssistantTarget,
} from './pipelineAssistantScope';

export function openPipelineAssistantChat(
  inEditView: boolean,
  target: PipelineAssistantTarget,
): void {
  const store = useChatStore.getState();
  const shown = useNavigationStore.getState().workflowEdit;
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
