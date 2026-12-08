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

/**
 * Swaps a draft that just saved for its saved target, without asking and
 * over the current history entry (CAN-4072). It runs after the save settles,
 * so a save started from the unsaved-changes prompt lets that prompt's
 * navigation through first; when the navigation left the draft, there is
 * nothing to swap.
 */
export function replaceSavedDraft(
  draftKey: string,
  saved: WorkflowEditTarget,
  canReplace?: () => boolean,
): void {
  prepareSavedDraftReplacement(draftKey, saved, canReplace)();
}

/** Captures the editor to replace when the related changes finish saving. */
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
