// The workflow assistant chat scope the Pipeline Assistant shows (workflow
// assistant history plan, phase 01g2): the open workflow's or draft's
// `wf-<uuid>` scope in an edit view, the owner's Library scope in the
// Workflows drawer. Main resolves each for the owner selected now.

import { create } from 'zustand';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type WorkflowChatLocator,
} from '@canopy/desktop-shared/types';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  workflowEditKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export interface PipelineAssistantTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface PipelineAssistantScopeState {
  /** The scope the mounted assistant shows; null until it resolves. */
  readonly scopeId: string | null;
  /**
   * The item that scope was resolved for: an edit view's
   * {@link workflowEditAssistantItemKey}, or {@link LIBRARY_ASSISTANT_ITEM_KEY}.
   */
  readonly itemKey: string | null;
  readonly setScope: (scopeId: string | null, itemKey: string | null) => void;
}

export const usePipelineAssistantScopeStore =
  create<PipelineAssistantScopeState>((set) => ({
    scopeId: null,
    itemKey: null,
    setScope: (scopeId, itemKey): void => set({ scopeId, itemKey }),
  }));

/** The Library drawer's item key. */
export const LIBRARY_ASSISTANT_ITEM_KEY = 'library';

/** An edit view's item key: one per shown workflow, draft or other item. */
export function workflowEditAssistantItemKey(
  target: WorkflowEditTarget,
): string {
  return `edit:${workflowEditKey(target)}`;
}

/** The owner's Library drawer chat, bound to no one workflow. */
export const LIBRARY_ASSISTANT_LOCATOR: WorkflowChatLocator = {
  kind: 'library',
};

export function pipelineAssistantTarget(
  scopeId: string,
): PipelineAssistantTarget {
  return { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: scopeId };
}

/** The chat store key of a scope's chats. */
export function pipelineAssistantChatKey(scopeId: string): string {
  return `${PIPELINE_EDITOR_PROJECT_ID}/${scopeId}`;
}

/** The target the mounted assistant shows, or null before it resolves. */
export function currentPipelineAssistantTarget(): PipelineAssistantTarget | null {
  const { scopeId } = usePipelineAssistantScopeStore.getState();
  return scopeId === null ? null : pipelineAssistantTarget(scopeId);
}

/** The scope main resolves for a locator and the owner selected now. */
export async function resolvePipelineAssistantScope(
  locator: WorkflowChatLocator,
  expectedOwner: string = selectedOwnerKey(),
): Promise<string> {
  const { scopeId } = await window.api.pipelineEditor.resolveWorkflowChatScope({
    locator,
    expectedOwner,
  });
  return scopeId;
}

/** The owner this window shows, as main names it. */
export function selectedOwnerKey(): string {
  return serializeWorkspaceContext(
    useWorkspaceContextStore.getState().state.context,
  );
}

/**
 * The Library drawer's target: the shown one when the drawer has resolved
 * it, otherwise resolved now, for callers that open the drawer themselves.
 */
export async function ensureLibraryAssistantTarget(): Promise<PipelineAssistantTarget> {
  const shown = usePipelineAssistantScopeStore.getState();
  if (shown.scopeId !== null && shown.itemKey === LIBRARY_ASSISTANT_ITEM_KEY)
    return pipelineAssistantTarget(shown.scopeId);
  return pipelineAssistantTarget(
    await resolvePipelineAssistantScope(LIBRARY_ASSISTANT_LOCATOR),
  );
}

/**
 * The scope the assistant shows for the item `itemKey`, or undefined while it
 * shows another item's or none: an editor is bound to its own item's scope
 * only.
 */
export function shownWorkflowScopeIdForItem(
  itemKey: string,
): string | undefined {
  const shown = usePipelineAssistantScopeStore.getState();
  return shown.scopeId !== null && shown.itemKey === itemKey
    ? shown.scopeId
    : undefined;
}
