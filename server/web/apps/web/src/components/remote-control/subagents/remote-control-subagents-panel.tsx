'use client';

import { useCallback, useEffect, useMemo, useRef, type JSX } from 'react';
import { isSubagentChatKind } from '@canopy/agent-transcript';
import { LifetimeLimitNotice } from '@canopy/ui-app';
import {
  SubagentsPanel,
  useSubagentScopeViewState,
  useSubagentViewStateStore,
  type SubagentCommandResult,
  type SubagentTreeLoadState,
} from '@canopy/ui-app/subagents';
import {
  SUBAGENTS_STOP_FAILED_LABEL,
  SUBAGENTS_STOP_UNAVAILABLE_LABEL,
  type SubagentNode,
} from '@canopy/ui-shared';
import type { PanelContentProps } from '@canopy/ui-shared/panels';
import { remoteControlPanelWorktreeKey } from '../panels/panel-layout-persistence';
import { openRemoteControlSubagentChatPanel } from '../panels/subagent-panel-open';
import type { RemoteControlPanelRegistryContext } from '../panels/remote-control-panel-registry';
import { REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES } from './remote-control-subagent-capabilities';
import { remoteControlSubagentViewStatePersistence } from './remote-control-subagent-view-state-persistence';
import { useCloudSubagentInputs } from './use-cloud-subagent-inputs';
import { useCloudManagedDelegations } from '../chat/use-cloud-managed-delegations';
import { useRemoteControlWorktreeSubagents } from './use-remote-control-subagent-data';

export interface RemoteControlSubagentsPanelHostProps {
  readonly panel: PanelContentProps;
  readonly context: RemoteControlPanelRegistryContext;
}

/**
 * Portal and cloud adapter that feeds one worktree's subagent roots: its open
 * chats, and on cloud also closed tabs with live work and Core's task rows.
 */
export function RemoteControlSubagentsPanelHost({
  panel,
  context,
}: RemoteControlSubagentsPanelHostProps): JSX.Element {
  const worktreeKey = remoteControlPanelWorktreeKey({
    sessionId: context.sessionId,
    workspaceLocalId: context.target.workspaceLocalId,
    worktreeLocalId: context.target.worktreeLocalId,
  });
  const scopeKey = worktreeKey;
  const scopeView = useSubagentScopeViewState(scopeKey);
  const capabilities =
    context.subagentCapabilities ?? REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES;
  const cloud = useCloudSubagentInputs({
    state: context.state,
    target: context.target,
    rootChatId: scopeView.selectedRootId ?? undefined,
    isVisible: panel.isVisible,
  });
  // The selected cloud root's delegates, live, and their Stop (CAN-6303).
  const delegationRootId = scopeView.selectedRootId ?? undefined;
  // While the root's turn runs, its agent may start a new run on a settled
  // delegate: read on, as the chat panel does.
  const rootTurnActive = context.state.chatMessages.some(
    (message) =>
      message.localChatId === delegationRootId &&
      (message.status === 'streaming' || message.status === 'pending'),
  );
  const delegations = useCloudManagedDelegations({
    chatId: delegationRootId,
    enabled: capabilities.stop && panel.isVisible,
    parentActive: rootTurnActive,
  });
  const cloudInputs = useMemo(
    () =>
      delegationRootId === undefined || delegations.snapshots.size === 0
        ? cloud.inputs
        : {
            // Without Core task reads (native agents) the delegates still
            // read live.
            ...(cloud.inputs ?? {}),
            managedSnapshotsByChatId: new Map([
              [delegationRootId, delegations.snapshots],
            ]),
          },
    [cloud.inputs, delegationRootId, delegations.snapshots],
  );
  const data = useRemoteControlWorktreeSubagents({
    state: context.state,
    target: context.target,
    isVisible: panel.isVisible,
    ...(context.isChatTranscriptPending
      ? { isChatTranscriptPending: context.isChatTranscriptPending }
      : {}),
    ...(cloudInputs ? { cloud: cloudInputs } : {}),
  });
  const selectedRoot = data.rootChats.find(
    (root) => root.id === scopeView.selectedRootId,
  );
  const selectedRootId = selectedRoot?.id ?? null;
  const selectedTreeData = selectedRootId
    ? (data.treeDataByChatId.get(selectedRootId) ?? null)
    : null;
  const tree = selectedTreeData?.tree ?? null;
  // The root's cards: each is read on its own once it closes, even when
  // this panel first watches the root after its delegates stopped.
  const shownDelegationIds = Array.from(
    selectedTreeData?.partsByDelegationId.keys() ?? [],
  ).join('\n');
  const trackDelegations = delegations.track;
  useEffect(() => {
    if (shownDelegationIds !== '')
      trackDelegations(shownDelegationIds.split('\n'));
  }, [shownDelegationIds, trackDelegations]);
  const rowsLoading =
    selectedTreeData === null && cloud.rootTaskRows?.status === 'loading';
  const treeState: SubagentTreeLoadState =
    selectedRoot?.loading === true ||
    rowsLoading ||
    (context.hydrating && selectedTreeData === null)
      ? { status: 'loading' }
      : { status: 'ready' };

  const previousOpenChatIds = useRef({
    scopeKey,
    ids: data.openChatIds,
  });
  useEffect(() => {
    const previous = previousOpenChatIds.current;
    if (previous.scopeKey !== scopeKey || context.hydrating) {
      previousOpenChatIds.current = { scopeKey, ids: data.openChatIds };
      return;
    }
    const openChatIds = new Set(data.openChatIds);
    const removedIds = previous.ids.filter(
      (chatId) => !openChatIds.has(chatId),
    );
    if (removedIds.length > 0) {
      useSubagentViewStateStore
        .getState()
        .forgetSubagentRootChats(scopeKey, removedIds);
    }
    previousOpenChatIds.current = { scopeKey, ids: data.openChatIds };
  }, [context.hydrating, data.openChatIds, scopeKey]);

  const onSelectRoot = useCallback(
    (rootId: string): void => {
      useSubagentViewStateStore.getState().setSelectedRoot(scopeKey, rootId);
    },
    [scopeKey],
  );
  const onOpenChat = useCallback(
    (node: SubagentNode): void => {
      if (selectedRootId === null || !isSubagentChatKind(node.kind)) return;
      openRemoteControlSubagentChatPanel(worktreeKey, {
        rootChatId: selectedRootId,
        subagentId: node.id,
        subagentKind: node.kind,
        title: node.title,
      });
    },
    [selectedRootId, worktreeKey],
  );
  const stopDelegation = delegations.stop;
  const onStop = useCallback(
    async (node: SubagentNode): Promise<SubagentCommandResult> => {
      if (
        stopDelegation === undefined ||
        node.kind !== 'managed' ||
        selectedRootId !== delegationRootId
      )
        return { ok: false, error: SUBAGENTS_STOP_UNAVAILABLE_LABEL };
      return (await stopDelegation(node.id))
        ? { ok: true }
        : { ok: false, error: SUBAGENTS_STOP_FAILED_LABEL };
    },
    [delegationRootId, selectedRootId, stopDelegation],
  );

  return (
    <div
      data-testid="remote-control-subagents-panel"
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
    >
      <SubagentsPanel
        scopeKey={scopeKey}
        lifetimeNotice={
          <LifetimeLimitNotice
            projectId={context.target.workspaceLocalId}
            worktreeId={context.target.worktreeLocalId}
            placement="panel"
          />
        }
        rootChats={data.rootChats}
        selectedRootId={selectedRootId}
        tree={tree}
        treeState={treeState}
        capabilities={capabilities}
        persistence={remoteControlSubagentViewStatePersistence}
        showWorkspaceDetails={true}
        onSelectRoot={onSelectRoot}
        onOpenChat={onOpenChat}
        onStop={onStop}
      />
    </div>
  );
}
