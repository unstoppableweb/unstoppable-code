'use client';

import {
  AutomationsPanel,
  isAutomationsPanelVariant,
} from '@canopy/ui-app/workflows';
import { ProviderQuotaPanel } from '@canopy/ui-app/provider-quotas';
import { RemoteControlTerminalPanel } from './remote-control-terminal-panel';
import type { SyncedInventoryPause } from '@/lib/desktop-inventory/synced-inventory-client';
import type { CloudTerminalControl } from '@/lib/cloud-client/terminal/cloud-terminal-runtime';
import { lazy, Suspense, useState, type JSX, type ReactNode } from 'react';
import {
  ChatThreadVisibleContext,
  isActivitySectionVisibleForTarget,
} from '@canopy/app-state';
import { ChatVisualsPanel, ClaudeModPaneView } from '@canopy/ui-app';
import { isModPanePanelInstance } from '@canopy/protocol';
import type { PanelContentProps } from '@canopy/ui-shared/panels';
import type {
  RemoteControlChatSetUnreadPayload,
  RemoteControlCodeViewerSelection,
  RemoteControlConnectionStatus,
  RemoteControlFileReadPayload,
} from '@canopy/protocol/remote-control/shell';
import type { RemoteControlChatReadReceipts } from '../remote-control-chats-read-receipts';
import { remoteControlChatIdFromInstance } from './chat-panel-binding';
import { provisionalWorktreeChatId } from '../provisional-chat-id';
import { RemoteControlChatView } from '../remote-control-chat-view';
import { RemoteControlCodeViewerPanel } from '../remote-control-shared-file-viewer';
import { remoteControlRawViewLabel } from '../remote-control-raw-view-label';
import { RemoteControlFileExplorerPanel } from './remote-control-file-explorer-panel';
import {
  RemoteControlActivityCardBody,
  RemoteControlSharedActivityPanel,
} from '../remote-control-shared-activity-panel';
import type { RemoteControlPanelProps } from '../remote-control-panel-stub';
import type { RemoteControlSidebarTarget } from '../remote-control-target-types';
import type {
  RemoteControlPipelineDescriptorEntity,
  RemoteControlSessionShellState,
} from '../remote-control-types';
import { isRemoteControlActivityCardSectionId } from './remote-control-activity-card-sections';
import { deliverableTreeChatsOf } from '@/lib/cloud-client/deliverables-fallback';
import type { ChatSelectionChangeHandler } from '../chat-selection-change';
import type { SubagentViewerCapabilities } from '@canopy/ui-app/subagents';
import { PairedChatView } from '@/components/chat/paired-chats-empty';
import { RemoteControlSubagentChatActionsProvider } from '../subagents/remote-control-subagent-chat-actions';
import { remoteControlPanelWorktreeKey } from './panel-layout-persistence';
import { ErrorState } from '@canopy/ui-shared/components';
import type { DirectProviderUsageControls } from '@/components/chat/use-direct-provider-usage';

const RemoteControlSubagentsPanelHost = lazy(() =>
  import('../subagents/remote-control-subagents-panel').then((module) => ({
    default: module.RemoteControlSubagentsPanelHost,
  })),
);
const RemoteControlSubagentChatPanelHost = lazy(() =>
  import('../subagents/remote-control-subagent-chat-panel').then((module) => ({
    default: module.RemoteControlSubagentChatPanelHost,
  })),
);

const PROVIDER_USAGE_HOST_OUTDATED =
  'Update the desktop app to see provider quotas.';

export interface RemoteControlPanelRegistryContext {
  readonly failureRetrySupported?: boolean;
  readonly scriptsReviewAction?: ReactNode;
  readonly terminalEnabled?: boolean;
  readonly providerQuotasEnabled?: boolean;
  readonly providerUsageHost?: DirectProviderUsageControls;
  readonly cloudTerminal?: CloudTerminalControl;
  readonly sessionId: string;
  readonly state: RemoteControlSessionShellState;
  readonly target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
  readonly opening?: number;
  readonly visibleStatus: RemoteControlConnectionStatus;
  readonly commandsDisabled: boolean;
  readonly isChatCommandDisabled?: (
    chatId: string | undefined,
  ) => boolean | undefined;
  readonly isChatTranscriptPending?: (chatId: string | undefined) => boolean;
  readonly hydrating: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  readonly effectiveWorktreeChatId?: string;
  readonly selectedWorktreeChat?: { worktreeLocalId: string; chatId: string };
  readonly requestedWorktreeChatId?: string;
  readonly onSelectedChatIdChange: ChatSelectionChangeHandler;
  readonly composerNotice?: (chatId: string) => ReactNode;
  readonly onRetargetCreditRecovery?: (
    commandId: string,
    chatId: string,
  ) => void;
  readonly renderLatestTurnAction?: (
    chatId: string,
    context: { readonly disabled: boolean },
  ) => ReactNode;
  readonly codeSelection: RemoteControlCodeViewerSelection | null;
  readonly codeSelectionNonce: number;
  readonly onOpenCode: (selection: RemoteControlCodeViewerSelection) => void;
  readonly onFilesRenamed: (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
    moved: ReadonlySet<string>,
  ) => void;
  readonly onCloseCode: () => void;
  readonly emptyState?: ReactNode;
  readonly transcriptEpochByChat?: Readonly<Record<string, number>>;
  readonly snapshotMessagesAuthoritativeByChat?: Readonly<
    Record<string, boolean>
  >;
  readonly sharedChatIds?: readonly string[];
  readonly viewOnlySharedChatIds?: readonly string[];
  readonly olderFormatChatIds?: readonly string[];
  readonly accessLostSharedChatContainers?: Readonly<
    Record<string, string | null>
  >;
  readonly chatAttachmentsEnabled?: boolean;
  readonly chatSetUnreadEnabled?: boolean;
  readonly worktreeChatReadReceipts?: RemoteControlChatReadReceipts;
  readonly onChatUnreadMarked?: (
    payload: RemoteControlChatSetUnreadPayload,
  ) => void;
  readonly pipelineControlEnabled?: boolean;
  readonly activitySectionIds?: readonly string[];
  readonly taskSummary?: boolean;
  readonly syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  readonly syncPause?: SyncedInventoryPause | null;
  readonly subagentCapabilities?: SubagentViewerCapabilities;
}

export function remoteControlFilePanelInstance(
  selection: RemoteControlCodeViewerSelection,
): Readonly<Record<string, string>> {
  const filePath =
    selection.kind === 'file'
      ? selection.request.relativePath
      : (selection.request.path ?? selection.title);
  return {
    fileTabId: `${selection.kind}:${filePath}`,
    filePath,
  };
}

function LazyChatPane({
  isVisible,
  children,
}: {
  readonly isVisible: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const [hasBeenShown, setHasBeenShown] = useState(isVisible);
  if (isVisible && !hasBeenShown) setHasBeenShown(true);
  if (!isVisible && !hasBeenShown) return <></>;
  return (
    <ChatThreadVisibleContext.Provider value={isVisible}>
      {children}
    </ChatThreadVisibleContext.Provider>
  );
}

export function renderRemoteControlPanelContent(
  props: PanelContentProps,
  context: RemoteControlPanelRegistryContext,
): ReactNode {
  switch (props.kind) {
    case 'automations':
      return (
        <AutomationsPanel
          panelId={props.panelId}
          variant={
            isAutomationsPanelVariant(props.instance?.variant)
              ? props.instance.variant
              : 'full'
          }
          projectId={context.target.workspaceLocalId}
          worktreeId={context.target.worktreeLocalId}
        />
      );
    case 'usage':
      return (
        <ProviderQuotaPanel
          key={`${context.sessionId}:${context.target.workspaceLocalId}`}
          workspaceLocalId={context.target.workspaceLocalId}
          projection={context.state.providerUsage}
          disabled={
            context.commandsDisabled || context.visibleStatus !== 'active'
          }
          isVisible={props.isVisible}
          onVisible={context.providerUsageHost?.load}
          onProjection={context.providerUsageHost?.apply}
          onRefreshStart={context.providerUsageHost?.beginRefresh}
          onRefreshFailed={context.providerUsageHost?.handleRefreshFailure}
          {...(context.providerUsageHost?.hostOutdated === true
            ? { unavailableMessage: PROVIDER_USAGE_HOST_OUTDATED }
            : {})}
        />
      );
    case 'terminal':
      return context.terminalEnabled ? (
        <RemoteControlTerminalPanel {...props} context={context} />
      ) : null;
    case 'chat': {
      const boundChatId = remoteControlChatIdFromInstance(props.instance);
      const chatId = boundChatId ?? context.effectiveWorktreeChatId;
      const chatCommandOverride = context.isChatCommandDisabled?.(chatId);
      const chatView = (
        <RemoteControlChatView
          failureRetrySupported={context.failureRetrySupported}
          sessionId={context.sessionId}
          state={context.state}
          target={context.target}
          visibleStatus={context.visibleStatus}
          commandsDisabled={chatCommandOverride ?? context.commandsDisabled}
          transcriptPending={context.isChatTranscriptPending?.(chatId) === true}
          hydrating={context.hydrating}
          onSendCommand={context.onSendCommand}
          effectiveWorktreeChatId={chatId}
          selectedWorktreeChat={context.selectedWorktreeChat}
          onSelectedChatIdChange={
            boundChatId === undefined
              ? context.onSelectedChatIdChange
              : undefined
          }
          hideChatTabBar={boundChatId !== undefined}
          {...(boundChatId === undefined ? {} : { chatIdIsBound: true })}
          onOpenCode={context.onOpenCode}
          emptyState={context.emptyState}
          composerNotice={context.composerNotice}
          onRetargetCreditRecovery={context.onRetargetCreditRecovery}
          renderLatestTurnAction={context.renderLatestTurnAction}
          transcriptEpochByChat={context.transcriptEpochByChat}
          snapshotMessagesAuthoritativeByChat={
            context.snapshotMessagesAuthoritativeByChat
          }
          sharedChatIds={context.sharedChatIds}
          viewOnlySharedChatIds={context.viewOnlySharedChatIds}
          olderFormatChatIds={context.olderFormatChatIds}
          accessLostSharedChatContainers={
            context.accessLostSharedChatContainers
          }
        />
      );
      return (
        <LazyChatPane isVisible={props.isVisible}>
          <PairedChatView
            workspaceId={context.target.workspaceLocalId}
            chatView={chatView}
          >
            <RemoteControlSubagentChatActionsProvider
              worktreeKey={remoteControlPanelWorktreeKey({
                sessionId: context.sessionId,
                workspaceLocalId: context.target.workspaceLocalId,
                worktreeLocalId: context.target.worktreeLocalId,
              })}
              rootChatId={
                chatId ??
                provisionalWorktreeChatId(context.target.worktreeLocalId)
              }
            >
              {chatView}
            </RemoteControlSubagentChatActionsProvider>
          </PairedChatView>
        </LazyChatPane>
      );
    }
    case 'file-diff': {
      const selection = context.codeSelection;
      const matchesPane =
        selection !== null &&
        remoteControlFilePanelInstance(selection).fileTabId ===
          props.instance?.fileTabId;
      return matchesPane ? (
        <RemoteControlCodeViewerPanel
          key={context.codeSelectionNonce}
          selection={selection}
          onClose={context.onCloseCode}
          savedCopyChats={deliverableTreeChatsOf(
            context.state.chatSummaries,
            context.target.worktreeLocalId,
          )}
          rawViewLabel={remoteControlRawViewLabel(
            context.state.workspaces,
            context.target.workspaceLocalId,
          )}
        />
      ) : (
        <div className="flex h-full items-center justify-center fg-secondary">
          The selected file is no longer available.
        </div>
      );
    }
    case 'activity-section':
      return (
        <RemoteControlSharedActivityPanel
          scriptsReviewAction={context.scriptsReviewAction}
          state={context.state}
          target={context.target}
          commandsDisabled={context.commandsDisabled}
          selectedChatId={context.effectiveWorktreeChatId}
          onSendCommand={context.onSendCommand}
          onOpenCode={context.onOpenCode}
          hydrating={context.hydrating}
          chatAttachmentsEnabled={context.chatAttachmentsEnabled === true}
          pipelineControlEnabled={context.pipelineControlEnabled === true}
          variant="grid"
          panelId={props.panelId}
          sessionId={context.sessionId}
        />
      );
    case 'chat-visuals': {
      const chatId = props.instance?.chatId;
      return chatId ? (
        <div
          data-testid="panel-content-chat-visuals"
          data-panel-id={props.panelId}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <ChatVisualsPanel
            sourceKey={JSON.stringify({
              sessionId: context.sessionId,
              chat: {
                scope: 'worktree',
                projectId: context.target.workspaceLocalId,
                worktreeId: context.target.worktreeLocalId,
              },
              chatId,
            })}
          />
        </div>
      ) : null;
    }
    case 'mod-pane': {
      const { instance } = props;
      return isModPanePanelInstance(instance) ? (
        <div
          data-testid="panel-content-mod-pane"
          data-panel-id={props.panelId}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <ClaudeModPaneView
            key={`${context.target.workspaceLocalId}/${context.target.worktreeLocalId}/${instance.chatId}/${instance.paneId}`}
            chat={{
              projectId: context.target.workspaceLocalId,
              worktreeId: context.target.worktreeLocalId,
              chatId: instance.chatId,
            }}
            paneId={instance.paneId}
          />
        </div>
      ) : null;
    }
    case 'file-explorer':
      return (
        <RemoteControlFileExplorerPanel
          state={context.state}
          target={context.target}
          commandsDisabled={context.commandsDisabled}
          onSendCommand={context.onSendCommand}
          onOpenCode={context.onOpenCode}
          onFilesRenamed={context.onFilesRenamed}
          isVisible={props.isVisible}
          hydrating={context.hydrating}
          selectedChatId={context.effectiveWorktreeChatId}
        />
      );
    case 'activity-card': {
      const sectionId = props.instance?.sectionId;
      const workspaceType = context.state.workspaces.find(
        (workspace) => workspace.localId === context.target.workspaceLocalId,
      )?.type;
      if (
        !isActivitySectionVisibleForTarget(sectionId ?? '', workspaceType, {
          activitySectionIds: context.activitySectionIds,
          taskSummary: context.taskSummary,
        })
      ) {
        return null;
      }
      return isRemoteControlActivityCardSectionId(
        sectionId,
        context.target.workspaceLocalId,
      ) ? (
        <div
          data-testid={`activity-card-section-${sectionId}`}
          className="flex min-h-0 flex-1 flex-col overflow-auto p-3"
        >
          <RemoteControlActivityCardBody
            sectionId={sectionId}
            state={context.state}
            target={context.target}
            commandsDisabled={context.commandsDisabled}
            onSendCommand={context.onSendCommand}
            onOpenCode={context.onOpenCode}
            hydrating={context.hydrating}
            pipelineControlEnabled={context.pipelineControlEnabled === true}
            syncedPipelines={context.syncedPipelines ?? []}
            syncPause={context.syncPause ?? null}
            sessionId={context.sessionId}
            selectedChatId={context.effectiveWorktreeChatId}
          />
        </div>
      ) : (
        <div
          data-testid="activity-card-unknown-section"
          className="flex h-full items-center justify-center p-3 text-center fg-secondary"
        >
          This activity section is no longer available.
        </div>
      );
    }
    case 'subagents':
      return (
        <LazyChatPane isVisible={props.isVisible}>
          <Suspense fallback={null}>
            <RemoteControlSubagentsPanelHost panel={props} context={context} />
          </Suspense>
        </LazyChatPane>
      );
    case 'subagent-chat':
      return (
        <LazyChatPane isVisible={props.isVisible}>
          <Suspense fallback={null}>
            <RemoteControlSubagentChatPanelHost
              panel={props}
              context={context}
            />
          </Suspense>
        </LazyChatPane>
      );
    default:
      return (
        <ErrorState
          space="panel"
          testId="panel-unknown-kind"
          message={`Unknown panel kind: ${props.kind}`}
        />
      );
  }
}
