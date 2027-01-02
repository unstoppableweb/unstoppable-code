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
  readonly scopeId: string | null;
  readonly itemKey: string | null;
  readonly binding: WorkflowAssistantBinding | null;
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

export function workflowEditAssistantItemKey(
  target: WorkflowEditTarget,
): string {
  return `edit:${workflowEditKey(target)}`;
}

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

export function pipelineAssistantChatKey(scopeId: string): string {
  return `${PIPELINE_EDITOR_PROJECT_ID}/${scopeId}`;
}

export function currentPipelineAssistantTarget(
  edit: WorkflowEditTarget | undefined,
): PipelineAssistantTarget | null {
  const binding =
    edit?.kind === 'pipeline' ? mountedWorkflowAssistantBinding(edit) : null;
  return binding === null ? null : pipelineAssistantTarget(binding.scopeId);
}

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

export function shownWorkflowScopeIdForItem(
  itemKey: string,
): string | undefined {
  const shown = usePipelineAssistantScopeStore.getState();
  return shown.scopeId !== null && shown.itemKey === itemKey
    ? shown.scopeId
    : undefined;
}
