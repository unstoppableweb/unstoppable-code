'use client';

import { useCallback, useEffect, useMemo, type JSX } from 'react';
import { useWorkspaceCapabilities } from '@canopy/app-state';
import {
  TranscriptReadHostContext,
  type TranscriptReadHost,
} from '@canopy/ui-app';
import { CLOUD_ID_PREFIX } from '@/lib/canopy-client/workspaces-canopy-client';
import { useRemoteControlTranscriptReads } from '../remote-control-transcript-reads-context';
import {
  renderRemoteControlDelegationChildRows,
  renderRemoteControlDelegationChildBlock,
} from '../chat/remote-control-delegation-child-rows';
import {
  isSubagentChatKind,
  isSubagentGroupKind,
} from '@canopy/agent-transcript';
import { isSubagentChatPanelInstance } from '@canopy/protocol';
import {
  SubagentChatPanel,
  subagentCapabilitiesForKind,
  type SubagentLineageTarget,
} from '@canopy/ui-app/subagents';
import { SUBAGENT_CHAT_NOT_FOUND_LABEL } from '@canopy/ui-shared';
import { useChatHistory } from '../use-chat-history';
import type { PanelContentProps } from '@canopy/ui-shared/panels';
import { activateRemoteControlRootChatPanel } from './remote-control-subagent-root-send';
import { createRemoteControlSubagentRecipientSender } from './remote-control-subagent-root-send';
import { remoteControlPanelWorktreeKey } from '../panels/panel-layout-persistence';
import {
  openRemoteControlSubagentChatPanel,
  openRemoteControlSubagentsPanelFocusedOnNode,
} from '../panels/subagent-panel-open';
import type { RemoteControlPanelRegistryContext } from '../panels/remote-control-panel-registry';
import {
  REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES,
  remoteControlSubagentChatCapabilities,
} from './remote-control-subagent-capabilities';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { useCloudChatTaskControls } from '@/lib/cloud-client/agent-tasks/use-cloud-task-stops';
import { useRemoteControlSubagentNativeInterrupt } from './remote-control-subagent-native-interrupt';
import { RemoteControlSubagentChatActionsProvider } from './remote-control-subagent-chat-actions';
import { RemoteControlSubagentTranscript } from './remote-control-subagent-transcript';
import { useRemoteControlRootChatSubagents } from './use-remote-control-subagent-data';
import { useCloudSubagentInputs } from './use-cloud-subagent-inputs';
import { useCloudManagedDelegations } from '../chat/use-cloud-managed-delegations';
import { agentTaskForSubagentNode } from '@/lib/cloud/agent-task-tree-rows';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { useCloudTaskTranscript } from '@/lib/cloud-client/agent-tasks/use-cloud-subagent-data';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';
import { withPagedSubagentPart } from '@/lib/remote-control/cloud-subagent-paged-tree';

const NO_TASKS: readonly CloudAgentTask[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RemoteControlSubagentChatPanelHostProps {
  readonly panel: PanelContentProps;
  readonly context: RemoteControlPanelRegistryContext;
}

/** Portal adapter for a single managed subagent's chat transcript. */
export function RemoteControlSubagentChatPanelHost({
  panel,
  context,
}: RemoteControlSubagentChatPanelHostProps): JSX.Element {
  const instance = isSubagentChatPanelInstance(panel.instance)
    ? panel.instance
    : undefined;
  const rootChatId = instance?.rootChatId;
  const transcriptReads = useRemoteControlTranscriptReads();
  const ownerWorkspaceId = context.target.workspaceLocalId;
  const ownerWorktreeId = context.target.worktreeLocalId;
  // A cloud root's delegates, live, as the Subagents panel reads them.
  // While the root's turn runs, its agent may start a new run on a settled
  // delegate: read on, as the chat panel does.
  const rootTurnActive = context.state.chatMessages.some(
    (message) =>
      message.localChatId === rootChatId &&
      (message.status === 'streaming' || message.status === 'pending'),
  );
  // A managed delegate's page reads its own state with the chat's first
  // read: the open-only list leaves out a finished one (CAN-6789).
  const managedDelegationId =
    instance?.subagentKind === 'managed' ? instance.subagentId : undefined;
  const delegations = useCloudManagedDelegations({
    chatId: rootChatId,
    enabled: context.subagentCapabilities?.stop === true && panel.isVisible,
    ...(managedDelegationId !== undefined
      ? { delegationIdsKey: managedDelegationId }
      : {}),
    parentActive: rootTurnActive,
  });
  const subagentEpoch =
    instance === undefined ? 0 : delegations.epochOf(instance.subagentId);
  const cloudDelegatePages =
    useWorkspaceCapabilities(ownerWorkspaceId ?? '')
      .delegationTranscriptReads === true;
  const transcriptReadHost = useMemo<TranscriptReadHost | null>(() => {
    if (!ownerWorkspaceId || !ownerWorktreeId || !rootChatId) return null;
    if (ownerWorkspaceId.startsWith(CLOUD_ID_PREFIX))
      // A cloud delegate's own chat, over the web core (CAN-6303).
      return cloudDelegatePages
        ? {
            source: {
              scope: {
                workspaceId: ownerWorkspaceId,
                worktreeId: ownerWorktreeId,
                chatId: rootChatId,
              },
            },
            renderRows: renderRemoteControlDelegationChildRows,
            renderBlock: renderRemoteControlDelegationChildBlock,
            v2Available: false,
            // Bumps when this delegate changes: no child stream revision
            // exists.
            epoch: subagentEpoch,
          }
        : null;
    if (!transcriptReads.available) return null;
    return {
      source: {
        scope: {
          workspaceId: ownerWorkspaceId,
          worktreeId: ownerWorktreeId,
          chatId: rootChatId,
        },
      },
      renderRows: renderRemoteControlDelegationChildRows,
      renderBlock: renderRemoteControlDelegationChildBlock,
      v2Available: transcriptReads.v2Available,
      epoch: transcriptReads.epoch,
    };
  }, [
    cloudDelegatePages,
    subagentEpoch,
    transcriptReads.available,
    transcriptReads.v2Available,
    transcriptReads.epoch,
    ownerWorkspaceId,
    ownerWorktreeId,
    rootChatId,
  ]);
  const worktreeKey = remoteControlPanelWorktreeKey({
    sessionId: context.sessionId,
    workspaceLocalId: context.target.workspaceLocalId,
    worktreeLocalId: context.target.worktreeLocalId,
  });
  const cloud = useCloudSubagentInputs({
    state: context.state,
    target: context.target,
    rootChatId,
    isVisible: panel.isVisible,
  });
  const cloudInputs = useMemo(
    () =>
      rootChatId === undefined || delegations.snapshots.size === 0
        ? cloud.inputs
        : {
            // Without Core task reads (native agents) the delegates still
            // read live.
            ...(cloud.inputs ?? {}),
            managedSnapshotsByChatId: new Map([
              [rootChatId, delegations.snapshots],
            ]),
          },
    [cloud.inputs, rootChatId, delegations.snapshots],
  );
  const rootData = useRemoteControlRootChatSubagents({
    state: context.state,
    target: context.target,
    rootChatId,
    isVisible: panel.isVisible,
    ...(cloudInputs ? { cloud: cloudInputs } : {}),
  });
  const closedRoot = rootData.closedRoot !== undefined;
  // The root's cards: each is read on its own once it closes.
  const shownDelegationIds = Array.from(
    rootData.treeData?.partsByDelegationId.keys() ?? [],
  ).join('\n');
  const trackDelegations = delegations.track;
  useEffect(() => {
    if (shownDelegationIds !== '')
      trackDelegations(shownDelegationIds.split('\n'));
  }, [shownDelegationIds, trackDelegations]);
  const history = useChatHistory({
    sessionId: context.sessionId,
    chatId:
      panel.isVisible &&
      rootChatId !== undefined &&
      !rootData.messagesLoaded &&
      !closedRoot
        ? rootChatId
        : null,
    scope: 'worktree',
    workspaceLocalId: context.target.workspaceLocalId,
    worktreeLocalId: context.target.worktreeLocalId,
    hasCachedMessages: rootData.messagesLoaded,
    commandsDisabled:
      context.isChatCommandDisabled?.(rootChatId) ?? context.commandsDisabled,
    send: context.onSendCommand,
  });
  const cloudRoot = rootChatId !== undefined && isCloudLocalId(rootChatId);
  const rootTaskControls = useCloudChatTaskControls(
    cloudRoot ? rootChatId : undefined,
  );
  const capabilities = remoteControlSubagentChatCapabilities(
    context.subagentCapabilities ?? REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES,
    cloudRoot ? rootTaskControls.stop : undefined,
  );
  const transcriptPending =
    rootChatId !== undefined &&
    context.isChatTranscriptPending?.(rootChatId) === true;
  const isLoading =
    context.hydrating ||
    transcriptPending ||
    (history.loading && !rootData.messagesLoaded) ||
    (rootData.treeData === null && cloud.rootTaskRows?.status === 'loading') ||
    // Until its state is read, the delegate's card still holds the state it
    // was started in: a finished one would show Queued for a moment.
    (managedDelegationId !== undefined &&
      !delegations.isSettled(managedDelegationId));

  // A native agent whose card the loaded transcript lacks or cut short reads
  // its own Core transcript pages, with older pages on demand (CAN-5206).
  const selectedNode =
    instance === undefined
      ? undefined
      : rootData.treeData?.tree.nodes.get(instance.subagentId);
  const rowTasks = cloud.rootTaskRows?.tasks ?? NO_TASKS;
  const nodeTask =
    selectedNode === undefined
      ? undefined
      : agentTaskForSubagentNode(rowTasks, selectedNode);
  const loadedPart =
    selectedNode === undefined
      ? undefined
      : rootData.treeData?.nativePartsByNodeId?.get(selectedNode.id);
  const loadedPartData = isRecord(loadedPart?.data) ? loadedPart.data : {};
  const readsTaskTranscript =
    nodeTask !== undefined &&
    selectedNode !== undefined &&
    (closedRoot ||
      rootData.treeData?.taskRowNodeIds?.has(selectedNode.id) === true ||
      loadedPart === undefined ||
      loadedPartData['subBlocksTruncated'] === true);
  const taskTranscript = useCloudTaskTranscript({
    chatExternalId:
      readsTaskTranscript && rootChatId !== undefined
        ? cloudExternalIdOf(rootChatId)
        : undefined,
    taskId: readsTaskTranscript ? nodeTask?.taskId : undefined,
    tasks: rowTasks,
    enabled: panel.isVisible && readsTaskTranscript,
  });
  const transcriptPart = readsTaskTranscript
    ? taskTranscript.entry?.part
    : undefined;
  const selectedNodeId = selectedNode?.id;
  const pagedTreeData = useMemo(
    () =>
      withPagedSubagentPart(rootData.treeData, selectedNodeId, transcriptPart),
    [rootData.treeData, selectedNodeId, transcriptPart],
  );

  const onOpenLineage = useCallback(
    (target: SubagentLineageTarget): void => {
      if (target.kind === 'root') {
        activateRemoteControlRootChatPanel({
          worktreeKey,
          rootChatId: target.id,
          onSelectedChatIdChange: context.onSelectedChatIdChange,
        });
        return;
      }
      if (rootChatId === undefined) return;
      if (isSubagentGroupKind(target.kind)) {
        openRemoteControlSubagentsPanelFocusedOnNode(
          worktreeKey,
          rootChatId,
          target.id,
        );
        return;
      }
      if (!isSubagentChatKind(target.kind)) return;
      openRemoteControlSubagentChatPanel(worktreeKey, {
        rootChatId,
        subagentId: target.id,
        subagentKind: target.kind,
        title: target.title,
      });
    },
    [context.onSelectedChatIdChange, rootChatId, worktreeKey],
  );
  const onActivateRootChat = useCallback((): void => {
    if (rootChatId === undefined) return;
    activateRemoteControlRootChatPanel({
      worktreeKey,
      rootChatId,
      onSelectedChatIdChange: context.onSelectedChatIdChange,
    });
  }, [context.onSelectedChatIdChange, rootChatId, worktreeKey]);
  const canSendToRoot =
    rootChatId !== undefined &&
    !closedRoot &&
    !(
      context.isChatCommandDisabled?.(rootChatId) ?? context.commandsDisabled
    ) &&
    context.viewOnlySharedChatIds?.includes(rootChatId) !== true &&
    context.olderFormatChatIds?.includes(rootChatId) !== true;
  const onSendToRecipient = useMemo(
    () =>
      canSendToRoot && rootChatId !== undefined
        ? createRemoteControlSubagentRecipientSender({
            onSendCommand: context.onSendCommand,
            workspaceLocalId: context.target.workspaceLocalId,
            worktreeLocalId: context.target.worktreeLocalId,
            rootChatId,
            onActivateRootChat,
          })
        : undefined,
    [
      canSendToRoot,
      context.onSendCommand,
      context.target.worktreeLocalId,
      context.target.workspaceLocalId,
      onActivateRootChat,
      rootChatId,
    ],
  );

  const onInterruptNative = useRemoteControlSubagentNativeInterrupt({
    projectId: context.target.workspaceLocalId,
    worktreeId: context.target.worktreeLocalId,
    rootChatId: cloudRoot ? rootChatId : undefined,
    node:
      instance === undefined
        ? undefined
        : rootData.treeData?.tree.nodes.get(instance.subagentId),
    nativePart:
      instance === undefined
        ? undefined
        : rootData.treeData?.nativePartsByNodeId?.get(instance.subagentId),
  });

  const unavailable = (): JSX.Element => (
    <div
      data-testid="remote-control-subagent-chat-unavailable"
      className="flex h-full min-h-0 flex-1 items-center justify-center p-3 text-center text-xs fg-secondary"
    >
      {SUBAGENT_CHAT_NOT_FOUND_LABEL}
    </div>
  );

  if (!instance) {
    return (
      <div
        data-testid="remote-control-subagent-chat"
        className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
      >
        {unavailable()}
      </div>
    );
  }

  if (isLoading) {
    return (
      <div
        data-testid="remote-control-subagent-chat"
        className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
      >
        <SubagentChatPanel
          tree={null}
          subagentId={instance.subagentId}
          capabilities={capabilities}
          transcript={null}
          onOpenLineage={onOpenLineage}
        />
      </div>
    );
  }

  const treeData = pagedTreeData;
  const tree = treeData?.tree ?? null;
  const node = tree?.nodes.get(instance.subagentId);
  if ((!rootData.rootSummary && !closedRoot) || !treeData || !tree || !node) {
    return (
      <div
        data-testid="remote-control-subagent-chat"
        className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
      >
        {unavailable()}
      </div>
    );
  }

  const nodeCapabilities = subagentCapabilitiesForKind(capabilities, node.kind);
  const observations = treeData.partsByDelegationId.get(node.id) ?? [];
  const latestObservation =
    observations.length > 0 ? observations[observations.length - 1] : undefined;
  const rootChatBusy = context.state.chatMessages.some(
    (message) =>
      message.localChatId === rootChatId &&
      (message.status === 'streaming' || message.status === 'pending'),
  );

  return (
    <div
      data-testid="remote-control-subagent-chat"
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
    >
      <SubagentChatPanel
        tree={tree}
        subagentId={instance.subagentId}
        capabilities={nodeCapabilities}
        transcript={
          <RemoteControlSubagentChatActionsProvider
            worktreeKey={worktreeKey}
            rootChatId={instance.rootChatId}
          >
            <TranscriptReadHostContext.Provider value={transcriptReadHost}>
              <RemoteControlSubagentTranscript
                treeData={treeData}
                node={node}
                receivingContext={{
                  kind: 'project',
                  projectId: context.target.workspaceLocalId,
                }}
              />
            </TranscriptReadHostContext.Provider>
          </RemoteControlSubagentChatActionsProvider>
        }
        rootChatBusy={rootChatBusy}
        {...(transcriptPart !== undefined
          ? {
              hasOlder: taskTranscript.entry?.hasOlder === true,
              loadingOlder: taskTranscript.entry?.loadingOlder === true,
              onLoadOlder: taskTranscript.loadOlder,
            }
          : {})}
        executionMode={latestObservation?.delegation.executionMode}
        onOpenLineage={onOpenLineage}
        {...(onSendToRecipient ? { onSendToRecipient } : {})}
        {...(onInterruptNative ? { onInterruptNative } : {})}
      />
    </div>
  );
}
