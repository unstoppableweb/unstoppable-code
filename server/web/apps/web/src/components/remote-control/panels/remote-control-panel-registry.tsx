'use client';

/**
 * Portal panel registry for the L3 web subset. Exactly chat, file-diff,
 * activity-section, activity-card, file-explorer, chat-visuals, cloud
 * terminal, subagents, subagent-chat, and mod-pane have Portal hosts. Every other
 * persisted kind is a loud contract error.
 *
 * Chat panels are PER-CHAT (CAN-2519): `instance.chatTabId` binds a pane to one
 * chat, mirroring the desktop's panel-per-chat model. A bound pane renders only
 * that chat and must NOT report selection back -- the panel strip owns which
 * pane is active, so a bound pane echoing selection would fight it. The
 * `'current'` sentinel marks an unbound pane, which keeps the older
 * RemoteControlChatView selection model.
 *
 * Web intentionally excludes browser and
 * auxiliary-window/share/export behavior. File panels reuse the current
 * RemoteControlCodeViewerSelection supplied by the shell. `file-explorer` is NOT an
 * exclusion any more (REG-2871 C3): it hosts the shared flat FilesTab, gated on
 * `isVisible` so a hidden pane issues no file traffic, and the grid's Activity
 * pane hides its rail tabs so only one file-tree host runs.
 */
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
import { RemoteControlSubagentChatActionsProvider } from '../subagents/remote-control-subagent-chat-actions';
import { remoteControlPanelWorktreeKey } from './panel-layout-persistence';
import { ErrorState } from '@canopy/ui-shared/components';
import type { DirectProviderUsageControls } from '@/components/chat/use-direct-provider-usage';

// The subagent panels load on first open, off the chat page's first load.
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

/** An older desktop that cannot serve quotas to a browser (CAN-7433). */
const PROVIDER_USAGE_HOST_OUTDATED =
  'Update the desktop app to see provider quotas.';

export interface RemoteControlPanelRegistryContext {
  readonly failureRetrySupported?: boolean;
  readonly scriptsReviewAction?: ReactNode;
  readonly terminalEnabled?: boolean;
  readonly providerQuotasEnabled?: boolean;
  /** The direct computer's quota controls; absent without one (CAN-7433). */
  readonly providerUsageHost?: DirectProviderUsageControls;
  readonly cloudTerminal?: CloudTerminalControl;
  readonly sessionId: string;
  readonly state: RemoteControlSessionShellState;
  readonly target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
  readonly visibleStatus: RemoteControlConnectionStatus;
  readonly commandsDisabled: boolean;
  /** Additional read-only gate for a chat whose transcript is still loading. */
  readonly isChatCommandDisabled?: (
    chatId: string | undefined,
  ) => boolean | undefined;
  readonly isChatTranscriptPending?: (chatId: string | undefined) => boolean;
  readonly hydrating: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  readonly effectiveWorktreeChatId?: string;
  readonly selectedWorktreeChat?: { worktreeLocalId: string; chatId: string };
  /**
   * A chat the user asked to open in this worktree from outside it (Home
   * Continue, chat search, the Activity rail). It wins over the restored
   * layout's active panel until its panel has been shown once.
   */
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
  /**
   * Bumped by the shell on every open-file intent. Keys the file pane's
   * viewer subtree so re-selecting a file REMOUNTS it and the viewer's mount
   * effect re-reads — without this, a failed read (e.g. a 504 during the
   * post-reload reconnect window) would be stuck until the tab was closed
   * and reopened, because the shared viewer's fetch effect keys on the
   * deterministic request key alone.
   */
  readonly codeSelectionNonce: number;
  readonly onOpenCode: (selection: RemoteControlCodeViewerSelection) => void;
  /** Follows open files a Files-panel rename moved (CAN-6507). */
  readonly onFilesRenamed: (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
    moved: ReadonlySet<string>,
  ) => void;
  readonly onCloseCode: () => void;
  /**
   * Chat-view props the shell also hands its direct (non-grid) chat view. A
   * grid pane hosts the SAME chat, so it must carry them too: without
   * `composerNotice` a terminal cloud chat renders no notice — and so no
   * Continue/Fork — once the panel layout is what shows it.
   */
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
  /**
   * Whether the SELECTED target announces `chatAttachments` (REG-2871 C2).
   * Resolved by the shell through `capabilitiesForTarget`, so the grid's
   * activity pane gates the cloud Attachments section on the same per-target
   * answer the rail uses rather than the composite client's global union.
   */
  readonly chatAttachmentsEnabled?: boolean;
  /**
   * Whether the paired desktop accepts `portal.chat.set_unread` (CAN-4378),
   * resolved by the shell from the session capability. Gates the chat tab
   * menu's "Mark as unread" / "Mark as read" items.
   */
  readonly chatSetUnreadEnabled?: boolean;
  /**
   * The shell's session-local read receipts for worktree chats, so the tab
   * menu's read state agrees with the sidebar's unread dot.
   */
  readonly worktreeChatReadReceipts?: RemoteControlChatReadReceipts;
  /**
   * Told when the tab menu sends a mark, so the shell can stop re-reading
   * the chat on screen that the reader just marked unread.
   */
  readonly onChatUnreadMarked?: (
    payload: RemoteControlChatSetUnreadPayload,
  ) => void;
  /**
   * Whether the SELECTED target can drive pipeline runs (CAN-2865). Resolved
   * by the shell through `isActivitySectionInteractive('pipeline-runs', ...)`
   * over `capabilitiesForTarget`, for the same per-target reason
   * {@link chatAttachmentsEnabled} is.
   */
  readonly pipelineControlEnabled?: boolean;
  /**
   * The activity sections the SELECTED target's client implements
   * (`CanopyCapabilities.activitySectionIds`). Resolved by the shell through
   * `capabilitiesForTarget`, for the same per-target reason
   * {@link chatAttachmentsEnabled} is. Absent keeps every section the
   * workspace type shows; a list narrows the activity cards the grid renders,
   * restores and offers.
   */
  readonly activitySectionIds?: readonly string[];
  /**
   * The target has a task summary (`CanopyCapabilities.taskSummary`), so its
   * Summary card renders, restores and is offered. Absent hides it.
   */
  readonly taskSummary?: boolean;
  /**
   * Synced-inventory pipeline descriptors (CAN-2830), so the activity pane's
   * plan dispatch picker sees the same bundled/custom/project list the rail and
   * New Task do. Without it the picker reads live cached rows only, which a
   * worktree that has never been snapshotted does not have (CAN-3019).
   */
  readonly syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  /**
   * Set while the synced computer has paused syncing (CAN-7262), for the
   * plan dispatch picker's notice.
   */
  readonly syncPause?: SyncedInventoryPause | null;
  /**
   * Subagent viewer gates for the SELECTED target, mapped by the shell from
   * `capabilitiesForTarget` through `remoteControlSubagentViewerCapabilities`.
   * Absent reads as all-false (default-deny).
   */
  readonly subagentCapabilities?: SubagentViewerCapabilities;
}

/**
 * Derives the persisted instance binding for a file/diff selection. Lives
 * here (not the grid host) so both the shell's open-file flow and the
 * registry's identity gate share one derivation.
 */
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

/**
 * Defers a chat pane's first mount until the pane is actually shown.
 *
 * The grid keeps inactive panel content mounted, so with one pane per chat
 * EVERY hidden pane mounted a RemoteControlChatView and pulled its transcript — N
 * chats meant N history fetches on open. Once a pane has been shown it stays
 * mounted, so switching back is instant and no refetch churn is introduced.
 */
function LazyChatPane({
  isVisible,
  children,
}: {
  readonly isVisible: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  // Sticky: defer the FIRST mount until shown, then stay mounted so returning
  // to a pane is instant instead of refetching its transcript.
  //
  // The latch is React's documented "adjust state during render" pattern, not
  // an effect and not a ref: a ref read during render and a setState inside an
  // effect are both compiler violations, and this decision has to be made at
  // render time.
  const [hasBeenShown, setHasBeenShown] = useState(isVisible);
  if (isVisible && !hasBeenShown) setHasBeenShown(true);
  if (!isVisible && !hasBeenShown) return <></>;
  // A pane kept mounted behind another tab must not keep its transcript
  // retained in the shared chat store.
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
          // Quotas get no push: the panel loads them when it shows and
          // applies each Refresh's reply (CAN-7433).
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
      // Identity gate, mirroring the file-diff case below and the desktop's
      // per-chat panels: a pane renders ONLY the chat it is bound to
      // (`instance.chatTabId`). A panel restored from a pre-binding layout
      // carries no chat id; it falls back to the shell's active chat so an
      // older persisted layout still shows a transcript rather than nothing.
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
          // A BOUND panel renders one fixed chat, so it must not report a
          // selection: every mounted chat panel would report its own chat and
          // the last one to render would clobber the user's actual pick.
          // Selection is owned by the panel strip.
          onSelectedChatIdChange={
            boundChatId === undefined
              ? context.onSelectedChatIdChange
              : undefined
          }
          // The PANEL strip lists the chats now, so the in-panel strip would
          // be a duplicate second row.
          hideChatTabBar={boundChatId !== undefined}
          // A bound pane OWNS its chat id. Without this the view's
          // visible-tab clamp replaced a just-created chat (whose summary has
          // not been projected yet) with the first existing chat, so the new
          // pane sent to the PREVIOUS chat.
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
          {chatId === undefined ? (
            chatView
          ) : (
            <RemoteControlSubagentChatActionsProvider
              worktreeKey={remoteControlPanelWorktreeKey({
                sessionId: context.sessionId,
                workspaceLocalId: context.target.workspaceLocalId,
                worktreeLocalId: context.target.worktreeLocalId,
              })}
              rootChatId={chatId}
            >
              {chatView}
            </RemoteControlSubagentChatActionsProvider>
          )}
        </LazyChatPane>
      );
    }
    case 'file-diff': {
      // Identity gate: a pane renders ONLY the selection it is bound to
      // (instance.fileTabId). The shell keeps one live selection per worktree, so
      // without this gate every file pane would mirror whichever file was
      // opened last. Stale panes (e.g. restored from a persisted layout
      // across reloads) show an explicit unavailable state instead — never
      // another pane's content.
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
          // Grid-only, and threaded the same way `file-explorer` below takes
          // `isVisible`: only the registry knows this pane's identity and the
          // layout scope, and only the panel can see whether the rail is
          // empty. Together they let an empty rail collapse itself.
          panelId={props.panelId}
          sessionId={context.sessionId}
        />
      );
    case 'chat-visuals': {
      // Bound to one chat of this worktree; the chat's transcript publishes
      // its visuals and this pane lists them, as on desktop.
      const chatId = props.instance?.chatId;
      return chatId ? (
        <div
          data-testid="panel-content-chat-visuals"
          data-panel-id={props.panelId}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <ChatVisualsPanel
            // The key a chat's transcript would publish its visuals under.
            // None does on the web since Portal retired (CAN-5986), so the
            // pane lists none.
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
      // One pane a Claude Mod opened in a paired desktop's chat, drawn by the
      // shared pane view, as on desktop. The binding names the chat; the
      // worktree is the panel's own.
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
          // The grid keeps inactive tabs mounted, so the panel gates its
          // file-tree host on this. NOT `LazyChatPane`: the gate has to be
          // live (hiding stops requests), and NOT `isActive`, which is false
          // for a visible pane in a non-active split group.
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
