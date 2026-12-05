import { useEffect, useRef, useState } from 'react';
import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  resolvePipelineAssistantScope,
  selectedOwnerKey,
  usePipelineAssistantScopeStore,
} from './pipelineAssistantScope';

export interface WorkflowChatScopeRequest {
  /** The shown item (`workflowEditAssistantItemKey` or the Library's). */
  readonly itemKey: string;
  /** The item's locator, or null for an item with no assistant. */
  readonly locator: () => Promise<WorkflowChatLocator | null>;
}

export interface WorkflowChatScopeState {
  /** The resolved `wf-<uuid>` scope, or null while it resolves or failed. */
  readonly scopeId: string | null;
  /** Main refused the scope: another owner, or the item has none. */
  readonly failed: boolean;
}

/**
 * Resolves the assistant scope of the shown item (phase 01g2), and again
 * whenever the item or the selected owner changes, and publishes it as the
 * Pipeline Assistant's scope for that item. Until it resolves nothing is
 * shown, so input never lands in the scope it replaces.
 */
export function useWorkflowChatScope(
  request: WorkflowChatScopeRequest | null,
): WorkflowChatScopeState {
  const itemKey = request?.itemKey ?? null;
  // The effect runs per item; this is that item's locator.
  const locatorRef = useRef(request?.locator);
  locatorRef.current = request?.locator;
  const ownerKey = useWorkspaceContextStore((state) =>
    serializeWorkspaceContext(state.state.context),
  );
  const [state, setState] = useState<{
    key: string | null;
    scopeId: string | null;
    failed: boolean;
  }>({ key: null, scopeId: null, failed: false });
  const requestKey =
    itemKey === null ? null : JSON.stringify([itemKey, ownerKey]);

  useEffect(() => {
    const locate = locatorRef.current;
    if (itemKey === null || requestKey === null || locate === undefined) {
      usePipelineAssistantScopeStore.getState().setScope(null, null);
      return;
    }
    let cancelled = false;
    usePipelineAssistantScopeStore.getState().setScope(null, null);
    // The owner this request is for: main refuses it once another is
    // selected, even if this window hasn't seen the switch yet.
    const expectedOwner = selectedOwnerKey();
    void (async (): Promise<string> => {
      const locator = await locate();
      if (locator === null) throw new Error('This item has no assistant.');
      // A request superseded while its locator was read never reaches main.
      if (cancelled) throw new Error('Superseded.');
      return resolvePipelineAssistantScope(locator, expectedOwner);
    })().then(
      (scopeId) => {
        if (cancelled) return;
        setState({ key: requestKey, scopeId, failed: false });
        usePipelineAssistantScopeStore.getState().setScope(scopeId, itemKey);
      },
      () => {
        if (cancelled) return;
        setState({ key: requestKey, scopeId: null, failed: true });
      },
    );
    return (): void => {
      cancelled = true;
      const shown = usePipelineAssistantScopeStore.getState();
      if (shown.itemKey === itemKey) shown.setScope(null, null);
    };
  }, [itemKey, requestKey]);

  return state.key === requestKey && requestKey !== null
    ? { scopeId: state.scopeId, failed: state.failed }
    : { scopeId: null, failed: false };
}
