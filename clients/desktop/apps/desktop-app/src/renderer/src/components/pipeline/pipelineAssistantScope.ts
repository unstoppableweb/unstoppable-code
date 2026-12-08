// The workflow assistant chat scope the Pipeline Assistant shows (workflow
// assistant history plan): main resolves the open workflow's or draft's
// `wf-<uuid>` scope for the owner selected now.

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

export interface WorkflowAssistantBinding {
  readonly scopeId: string;
  readonly locator: WorkflowChatLocator;
  readonly routeKey: string;
  readonly ownerKey: string;
  readonly selectionRevision: number;
  readonly accountEpoch: number;
}

interface PipelineAssistantScopeState {
  /** The scope the mounted assistant shows; null until it resolves. */
  readonly scopeId: string | null;
  /**
   * The item that scope was resolved for: an edit view's
   * {@link workflowEditAssistantItemKey}, or {@link LIBRARY_ASSISTANT_ITEM_KEY}.
   */
  readonly itemKey: string | null;
  readonly binding: WorkflowAssistantBinding | null;
  /** Bumped when a draft save recovers scope registration after an earlier failure. */
  readonly retryVersion: number;
  readonly setScope: (
    scopeId: string | null,
    itemKey: string | null,
    binding?: WorkflowAssistantBinding,
  ) => void;
  readonly requestRetry: () => void;
}

export const usePipelineAssistantScopeStore =
  create<PipelineAssistantScopeState>((set) => ({
    scopeId: null,
    itemKey: null,
    binding: null,
    retryVersion: 0,
    setScope: (scopeId, itemKey, binding): void =>
      set({ scopeId, itemKey, binding: binding ?? null }),
    requestRetry: (): void =>
      set((state) => ({ retryVersion: state.retryVersion + 1 })),
  }));

interface PromotedWorkflowScopeHandoff {
  readonly fromItemKey: string;
  readonly toItemKey: string;
  readonly ownerKey: string;
}

let pendingPromotedScopeHandoff: PromotedWorkflowScopeHandoff | null = null;

/**
 * Records an in-flight draft-to-saved swap (CAN-8244 phase 02b) so the edit
 * view's assistant keeps its resolved `wf-<uuid>` scope mounted continuously
 * while confirming the promoted locator with main under the same owner.
 */
export function notePromotedWorkflowScopeHandoff(
  fromItemKey: string,
  toItemKey: string,
  ownerKey: string = selectedOwnerKey(),
): void {
  if (fromItemKey === toItemKey) return;
  pendingPromotedScopeHandoff = { fromItemKey, toItemKey, ownerKey };
}

export function isPromotedWorkflowScopeHandoff(
  fromItemKey: string | null,
  toItemKey: string | null,
  ownerKey: string,
): boolean {
  return (
    pendingPromotedScopeHandoff !== null &&
    fromItemKey !== null &&
    toItemKey !== null &&
    pendingPromotedScopeHandoff.fromItemKey === fromItemKey &&
    pendingPromotedScopeHandoff.toItemKey === toItemKey &&
    pendingPromotedScopeHandoff.ownerKey === ownerKey
  );
}

export function consumePromotedWorkflowScopeHandoff(
  fromItemKey: string | null,
  toItemKey: string | null,
  ownerKey: string,
): boolean {
  if (!isPromotedWorkflowScopeHandoff(fromItemKey, toItemKey, ownerKey)) {
    return false;
  }
  pendingPromotedScopeHandoff = null;
  return true;
}

export function clearPromotedWorkflowScopeHandoff(): void {
  pendingPromotedScopeHandoff = null;
}

/** The Library drawer's item key. */
export const LIBRARY_ASSISTANT_ITEM_KEY = 'library';

/** An edit view's item key: one per shown workflow, draft or other item. */
export function workflowEditAssistantItemKey(
  target: WorkflowEditTarget,
): string {
  return `edit:${workflowEditKey(target)}`;
}

/** The resolved binding the editor's mounted assistant actually displays. */
export function mountedWorkflowAssistantBinding(
  target: WorkflowEditTarget,
): WorkflowAssistantBinding | null {
  const { itemKey, binding } = usePipelineAssistantScopeStore.getState();
  const selection = captureWorkflowOwnerSelection();
  return itemKey === workflowEditAssistantItemKey(target) &&
    binding?.ownerKey === selection.ownerKey &&
    binding.selectionRevision === selection.revision &&
    binding.accountEpoch === selection.accountEpoch
    ? binding
    : null;
}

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
export function currentPipelineAssistantTarget(
  edit: WorkflowEditTarget | undefined,
): PipelineAssistantTarget | null {
  const binding =
    edit?.kind === 'pipeline' ? mountedWorkflowAssistantBinding(edit) : null;
  return binding === null ? null : pipelineAssistantTarget(binding.scopeId);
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

export function captureWorkflowOwnerSelection(): {
  ownerKey: string;
  revision: number;
  accountEpoch: number;
  isCurrent: () => boolean;
} {
  const { state, accountEpoch } = useWorkspaceContextStore.getState();
  const ownerKey = serializeWorkspaceContext(state.context);
  return {
    ownerKey,
    revision: state.revision,
    accountEpoch,
    isCurrent: () => {
      const current = useWorkspaceContextStore.getState();
      return (
        current.accountEpoch === accountEpoch &&
        current.state.revision === state.revision &&
        serializeWorkspaceContext(current.state.context) === ownerKey
      );
    },
  };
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
