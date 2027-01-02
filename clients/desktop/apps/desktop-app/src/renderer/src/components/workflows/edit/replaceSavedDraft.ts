import {
  workflowEditKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import {
  captureWorkflowOwnerSelection,
  notePromotedWorkflowScopeHandoff,
  workflowEditAssistantItemKey,
} from '@/components/pipeline/pipelineAssistantScope';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePipelineEditorBridgeStore } from '@/stores/pipelineEditorBridgeStore';
import { hasPendingWorkflowFieldEdits } from '@canopy/ui-app/workflows';

export function replaceSavedDraft(
  draftKey: string,
  saved: WorkflowEditTarget,
  canReplace?: () => boolean,
): void {
  prepareSavedDraftReplacement(draftKey, saved, canReplace)();
}

export function prepareSavedDraftReplacement(
  draftKey: string,
  saved: WorkflowEditTarget,
  canReplace?: () => boolean,
  onReplaced?: (target: WorkflowEditTarget) => void,
): () => void {
  const selection = captureWorkflowOwnerSelection();
  const editor =
    saved.kind === 'pipeline'
      ? usePipelineEditorBridgeStore.getState().editorController
      : null;
  const draftRevision = editor?.getEditor().getDraftRevision();
  const rawRevision = editor?.getRawYamlEditRevision();
  return (): void => {
    setTimeout(() => {
      if (!selection.isCurrent()) return;
      const navigation = useNavigationStore.getState();
      const shown = navigation.workflowEdit;
      if (shown === undefined || workflowEditKey(shown) !== draftKey) return;
      if (canReplace?.() === false) return;
      if (
        saved.kind === 'pipeline' &&
        (editor !== usePipelineEditorBridgeStore.getState().editorController ||
          editor?.getEditor().getDraftRevision() !== draftRevision ||
          editor?.getRawYamlEditRevision() !== rawRevision ||
          hasPendingWorkflowFieldEdits())
      )
        return;
      const next: WorkflowEditTarget = {
        ...saved,
        ...(shown.section !== undefined ? { section: shown.section } : {}),
        ...(shown.returnTo !== undefined ? { returnTo: shown.returnTo } : {}),
      };
      notePromotedWorkflowScopeHandoff(
        workflowEditAssistantItemKey(shown),
        workflowEditAssistantItemKey(next),
        selection.ownerKey,
      );
      navigation.replaceWorkflowEdit(next);
      onReplaced?.(next);
    }, 0);
  };
}
