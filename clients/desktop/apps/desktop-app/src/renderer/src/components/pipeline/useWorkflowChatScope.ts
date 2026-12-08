import { useEffect, useRef, useState } from 'react';
import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  captureWorkflowOwnerSelection,
  clearPromotedWorkflowScopeHandoff,
  consumePromotedWorkflowScopeHandoff,
  isPromotedWorkflowScopeHandoff,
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
 * shown, except during an explicit draft-to-saved promotion handoff under the
 * same owner where the active `wf-<uuid>` scope stays mounted while main
 * confirms the promoted locator (phase 02b).
 */
export function useWorkflowChatScope(
  request: WorkflowChatScopeRequest | null,
): WorkflowChatScopeState {
  const itemKey = request?.itemKey ?? null;
  // The effect runs per item; this is that item's locator.
  const locatorRef = useRef(request?.locator);
  locatorRef.current = request?.locator;
  const latestItemKeyRef = useRef<string | null>(itemKey);
  latestItemKeyRef.current = itemKey;
  const ownerKey = useWorkspaceContextStore((state) =>
    serializeWorkspaceContext(state.state.context),
  );
  const selectionRevision = useWorkspaceContextStore(
    (state) => state.state.revision,
  );
  const accountEpoch = useWorkspaceContextStore((state) => state.accountEpoch);
  const retryVersion = usePipelineAssistantScopeStore(
    (storeState) => storeState.retryVersion,
  );
  const [state, setState] = useState<{
    key: string | null;
    itemKey: string | null;
    ownerKey: string | null;
    scopeId: string | null;
    failed: boolean;
  }>({
    key: null,
    itemKey: null,
    ownerKey: null,
    scopeId: null,
    failed: false,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const handedOffRequestKeyRef = useRef<string | null>(null);
  const requestKey =
    itemKey === null
      ? null
      : JSON.stringify([itemKey, ownerKey, selectionRevision, accountEpoch]);

  useEffect(() => {
    return (): void => {
      handedOffRequestKeyRef.current = null;
      clearPromotedWorkflowScopeHandoff();
      const shown = usePipelineAssistantScopeStore.getState();
      if (shown.itemKey === latestItemKeyRef.current) {
        shown.setScope(null, null);
      }
    };
  }, []);

  useEffect(() => {
    const locate = locatorRef.current;
    if (itemKey === null || requestKey === null || locate === undefined) {
      handedOffRequestKeyRef.current = null;
      clearPromotedWorkflowScopeHandoff();
      usePipelineAssistantScopeStore.getState().setScope(null, null);
      return;
    }
    let cancelled = false;
    const prev = stateRef.current;
    const preservedScopeId =
      prev.scopeId !== null &&
      prev.ownerKey === ownerKey &&
      (handedOffRequestKeyRef.current === requestKey ||
        consumePromotedWorkflowScopeHandoff(prev.itemKey, itemKey, ownerKey))
        ? prev.scopeId
        : null;
    if (preservedScopeId !== null) {
      handedOffRequestKeyRef.current = requestKey;
      usePipelineAssistantScopeStore
        .getState()
        .setScope(preservedScopeId, itemKey);
    } else {
      handedOffRequestKeyRef.current = null;
      clearPromotedWorkflowScopeHandoff();
      usePipelineAssistantScopeStore.getState().setScope(null, null);
    }
    // The owner this request is for: main refuses it once another is
    // selected, even if this window hasn't seen the switch yet.
    const selection = captureWorkflowOwnerSelection();
    void (async (): Promise<{
      scopeId: string;
      locator: WorkflowChatLocator;
    }> => {
      const locator = await locate();
      if (locator === null) throw new Error('This item has no assistant.');
      // A request superseded while its locator was read never reaches main.
      if (cancelled || !selection.isCurrent()) throw new Error('Superseded.');
      const scopeId = await resolvePipelineAssistantScope(
        locator,
        selection.ownerKey,
      );
      return { scopeId, locator };
    })().then(
      ({ scopeId, locator }) => {
        if (cancelled || !selection.isCurrent()) return;
        handedOffRequestKeyRef.current = null;
        setState({
          key: requestKey,
          itemKey,
          ownerKey,
          scopeId,
          failed: false,
        });
        usePipelineAssistantScopeStore.getState().setScope(scopeId, itemKey, {
          scopeId,
          locator,
          routeKey: crypto.randomUUID(),
          ownerKey: selection.ownerKey,
          selectionRevision: selection.revision,
          accountEpoch: selection.accountEpoch,
        });
      },
      () => {
        if (cancelled) return;
        handedOffRequestKeyRef.current = null;
        setState({
          key: requestKey,
          itemKey,
          ownerKey,
          scopeId: null,
          failed: true,
        });
        const shown = usePipelineAssistantScopeStore.getState();
        if (shown.itemKey === itemKey) shown.setScope(null, null);
      },
    );
    return (): void => {
      cancelled = true;
      if (
        isPromotedWorkflowScopeHandoff(
          itemKey,
          latestItemKeyRef.current,
          selectedOwnerKey(),
        )
      ) {
        return;
      }
      const shown = usePipelineAssistantScopeStore.getState();
      if (shown.itemKey === itemKey) shown.setScope(null, null);
    };
  }, [itemKey, ownerKey, requestKey, retryVersion]);

  if (state.key === requestKey && requestKey !== null) {
    return { scopeId: state.scopeId, failed: state.failed };
  }
  const preservingHandoff =
    requestKey !== null &&
    state.scopeId !== null &&
    state.ownerKey === ownerKey &&
    (handedOffRequestKeyRef.current === requestKey ||
      isPromotedWorkflowScopeHandoff(state.itemKey, itemKey, ownerKey));
  return preservingHandoff
    ? { scopeId: state.scopeId, failed: false }
    : { scopeId: null, failed: false };
}
