'use client';

import {
  useCallback,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import { chatTabLabel, type PanelKind } from '@canopy/protocol';
import {
  getTerminalListStateLabel,
  isHiddenTerminalTabChipSignal,
  selectBucket,
  useTerminalActivityStore,
  useTerminalStore,
} from '@canopy/app-state/terminal';
import {
  useOnboardingTipsStore,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import {
  AgentIcon,
  ChatIcon,
  ChatVisualsIcon,
  FilesIcon,
  FolderIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons';
import {
  DataUsageIcon,
  WorkflowsIcon,
  LineChart1Icon,
  PluginsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  ActivityPingDot,
  Badge,
  ThinkingSpinner,
} from '@canopy/ui-shared/components';
import {
  PANEL_TAB_BUSY_ATTRIBUTE,
  PANEL_TAB_UNREAD_ATTRIBUTE,
  PanelChatTabAttentionGlyph,
  PanelChatTabBackgroundGlyph,
  PanelChatTabQuestionMarker,
  PanelFillChatTabGlyph,
  PanelTabLabelSkeleton,
  usePanelTabStyle,
} from '@canopy/ui-shared/components/panels';
import { unstable_rethrow } from 'next/navigation';
import { presentAppError } from '@canopy/protocol/app-errors';
import {
  ReportThisAction,
  type AppErrorBoundaryHost,
} from '@canopy/ui-app/feedback';
import {
  PanelGridSurface,
  type PanelAddTabMenuRenderProps,
  type PanelGridSurfaceServices,
} from '@canopy/ui-app/panel-grid-surface';
import { usePanelLayoutStore } from '@canopy/ui-app/panel-layout-store';
import type { RemoteControlPanelRegistryContext } from './remote-control-panel-registry';
import { renderRemoteControlPanelContent } from './remote-control-panel-registry';
import { useBrand } from '@/components/brand-provider';
import { captureWebAppError } from '@/lib/web-app-error';
import {
  createRemoteControlPanelLayoutPersistence,
  remoteControlPanelProjectId,
  remoteControlPanelWorktreeKey,
} from './panel-layout-persistence';
import {
  selectWorktreeChatListStatus,
  selectWorktreeChatSummaries,
} from '../remote-control-chat-selectors';
import type { RemoteControlChatSetUnreadPayload } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlChatSummaryEntity } from '../remote-control-types';
import {
  applyRemoteControlChatReadReceipts,
  type RemoteControlChatReadReceipts,
} from '../remote-control-chats-read-receipts';
import { webWorktreeReadStateChats } from '../use-web-sidebar-activity-host';
import { summaryHasUnansweredQuestion } from '../remote-control-question-landing';
import { RemoteControlPanelAddTabMenu } from './remote-control-panel-add-menu';
import { useRemoteControlPanelShortcuts } from './use-remote-control-panel-shortcuts';
import {
  useRemoteControlChatPanels,
  type UseRemoteControlChatPanelsResult,
} from './use-remote-control-chat-panels';
import { ModelProviderIcon } from '@canopy/ui-shared/components';
import {
  buildRemoteControlChatCloseTabCommand,
  buildRemoteControlChatCreateTabCommand,
} from '../../../lib/remote-control/state-mutation-service';
import {
  CHAT_VISUALS_PANEL_KIND,
  CHAT_VISUALS_PANEL_TITLE,
  getPanelLayoutViewModel,
} from '@canopy/ui-app/panel-layout-store';
import {
  CLOUD_ID_PREFIX,
  isCloudLocalId,
} from '../../../lib/canopy-client/workspaces-canopy-client';
import { openWorkspacePanel } from './file-panel-open';
import { createCloudTerminalPanel } from './terminal-panel-creation';
import {
  useArchiveScheduleCheck,
  type ArchiveScheduleCheckTarget,
} from '../use-archive-schedule-check';
import { useTerminalRename } from '@canopy/ui-app/terminal-core';
import { requestSelectedTerminalPanelFocus } from './terminal-panel-activation';
import {
  remoteControlChatIdFromInstance,
  remoteControlChatPanelId,
} from './chat-panel-binding';
import { closeRemoteControlTabKeepingChat } from './file-panel-open';
import { automationsPanelTabTitle } from '@canopy/ui-app/workflows';
import {
  WorkspacePanelToggles,
  WorkspaceChrome,
  type WorkspacePanelOptions,
} from '@canopy/ui-shared/components';
import {
  MOD_PANE_PANEL_NAME,
  useWorkspaceDrawers,
  useWorktreeActivity,
} from '@canopy/ui-app';

const EXCLUDED_KINDS: readonly PanelKind[] = ['browser', 'usage'];

function excludedPanelKinds(
  terminalEnabled: boolean,
  providerQuotasEnabled: boolean,
): readonly PanelKind[] {
  return [
    ...(terminalEnabled ? [] : (['terminal'] as const)),
    ...EXCLUDED_KINDS.filter(
      (kind) => kind !== 'usage' || !providerQuotasEnabled,
    ),
  ];
}

function titleForKind(kind: string): string {
  if (kind === 'automations') return 'Workflows';
  if (kind === 'usage') return 'Usage';
  if (kind === 'terminal') return 'Terminal';
  if (kind === 'chat') return 'Chat';
  if (kind === 'file-diff') return 'File';
  if (kind === 'activity-section') return 'Activity';
  if (kind === 'activity-card') return 'Activity';
  if (kind === 'file-explorer') return 'File explorer';
  if (kind === CHAT_VISUALS_PANEL_KIND) return CHAT_VISUALS_PANEL_TITLE;
  if (kind === 'subagents') return 'Subagents';
  if (kind === 'subagent-chat') return 'Subagent';
  if (kind === 'mod-pane') return MOD_PANE_PANEL_NAME;
  return kind;
}

// Same per-kind glyphs the desktop registry uses, so tab chrome reads
// identically across surfaces.
function iconForKind(kind: string): ReactNode {
  if (kind === 'automations') return <WorkflowsIcon />;
  if (kind === 'usage') return <DataUsageIcon />;
  if (kind === 'terminal') return <TerminalIcon />;
  if (kind === 'chat') return <ChatIcon />;
  if (kind === 'file-diff') return <FilesIcon />;
  if (kind === 'activity-section') return <LineChart1Icon />;
  if (kind === 'activity-card') return <LineChart1Icon />;
  if (kind === 'file-explorer') return <FolderIcon />;
  if (kind === CHAT_VISUALS_PANEL_KIND) return <ChatVisualsIcon />;
  if (kind === 'subagents' || kind === 'subagent-chat') return <AgentIcon />;
  if (kind === 'mod-pane') return <PluginsIcon />;
  return null;
}

/** Reporting renders under each panel's provider, so it uses the client in scope. */
function createPanelErrorHost(appName: string): AppErrorBoundaryHost {
  return {
    capture: (error, info) =>
      captureWebAppError(error, 'panel', info.componentStack),
    present: (appError) => presentAppError(appError, {}),
    renderReportAction: (appError, telemetry) => (
      <ReportThisAction
        error={appError}
        appName={appName}
        {...(telemetry ? { telemetry } : {})}
        variant="secondary"
      />
    ),
    rethrow: unstable_rethrow,
  };
}

// Context-independent services live at module scope so their identities are
// stable across renders — the shared surface's intent-callbacks memo keys on
// them, and the grid host is a renderer hot path. Only `renderPanelContent`
// closes over the per-render shell context.

function renderTabTooltipService(): ReactNode | null {
  return null;
}

interface TerminalPanelTabStateProps {
  projectId: string;
  worktreeId: string;
  terminalId: string;
}

/** `entriesByWorktree` key shared by `useTerminalActivityStore`. */
function terminalActivityWorktreeKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

/**
 * Narrow, primitive-returning subscriptions for the ONE `(worktreeKey,
 * terminalId)` entry this tab cares about, mirroring desktop's
 * `useTerminalActivityRunning` (`tab-display.tsx`). Each selector returns a
 * primitive, so an activity event for a different terminal or worktree never
 * rerenders this tab.
 */
function useTerminalRunning(worktreeKey: string, terminalId: string): boolean {
  return useTerminalActivityStore(
    (state) =>
      state.entriesByWorktree[worktreeKey]?.[terminalId]?.running ?? false,
  );
}

function useTerminalRunningProcessName(
  worktreeKey: string,
  terminalId: string,
): string | null {
  return useTerminalActivityStore(
    (state) =>
      state.entriesByWorktree[worktreeKey]?.[terminalId]?.processName ?? null,
  );
}

function TerminalPanelTabState({
  projectId,
  worktreeId,
  terminalId,
}: TerminalPanelTabStateProps): JSX.Element | null {
  const worktreeKey = terminalActivityWorktreeKey(projectId, worktreeId);
  const running = useTerminalRunning(worktreeKey, terminalId);
  const processName = useTerminalRunningProcessName(worktreeKey, terminalId);

  // Subscribe to the label only: output and unrelated terminal updates should
  // not rerender the tab chrome or the surrounding panel grid. Transport/
  // sleep signals (connection-lost, sandbox-asleep, pipe-error) are hidden on
  // every rendered tab, active or not — the in-panel recovery notice already
  // explains them (REG-2987 tab-chip policy). `exit N`, `history`, and
  // `closed` chips are unaffected.
  const label = useTerminalStore((state) => {
    const session = selectBucket(state, projectId, worktreeId)?.sessions[
      terminalId
    ];
    if (!session || isHiddenTerminalTabChipSignal(session.signal)) {
      return null;
    }
    return getTerminalListStateLabel(session);
  });

  if (!running && label === null) {
    return null;
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {running ? (
        <>
          <ActivityPingDot
            label={processName ? `Running: ${processName}` : 'Running'}
            testId={`panel-tab-terminal-running-${terminalId}`}
          />
          {processName ? (
            <span
              aria-hidden="true"
              className="max-w-30 truncate text-3xs fg-secondary"
            >
              {processName}
            </span>
          ) : null}
        </>
      ) : null}
      {label !== null ? (
        <Badge data-testid={`terminal-tab-state-${terminalId}`}>{label}</Badge>
      ) : null}
    </span>
  );
}

function noopService(): void {
  return undefined;
}

function noopChatActivated(): void {
  return undefined;
}

const NO_READ_RECEIPTS: RemoteControlChatReadReceipts = new Map();

/**
 * The chat tab menu's "Mark as unread" / "Mark as read" (CAN-4378), for the
 * grid's worktree chats. Created once and read live at call time, like the
 * close services, since the shared surface memoizes on handler identity.
 *
 * The read state goes through the shell's read receipts so the label agrees
 * with the sidebar dot. There is no optimistic update: the label and dot
 * follow the desktop's next snapshot.
 */
function makeChatReadStateServices(
  readContext: () => RemoteControlPanelRegistryContext,
): Required<
  Pick<PanelGridSurfaceServices, 'getChatReadState' | 'onSetChatUnread'>
> {
  const summaryOf = (
    context: RemoteControlPanelRegistryContext,
    chatId: string,
  ): RemoteControlChatSummaryEntity | undefined =>
    context.state.chatSummaries.find(
      (summary) =>
        summary.scope === 'worktree' &&
        summary.workspaceLocalId === context.target.workspaceLocalId &&
        summary.worktreeLocalId === context.target.worktreeLocalId &&
        summary.chatId === chatId,
    );
  return {
    getChatReadState: (chatTabId) => {
      const context = readContext();
      const summary = summaryOf(context, chatTabId);
      if (summary === undefined) return undefined;
      const [chat] = applyRemoteControlChatReadReceipts(
        webWorktreeReadStateChats([summary]),
        context.worktreeChatReadReceipts ?? NO_READ_RECEIPTS,
      );
      return chat?.hasUnread === true ? 'unread' : 'read';
    },
    onSetChatUnread: (chatTabId, unread) => {
      const context = readContext();
      const summary = summaryOf(context, chatTabId);
      if (summary === undefined) return;
      const { workspaceLocalId, worktreeLocalId } = context.target;
      const payload: RemoteControlChatSetUnreadPayload = {
        scope: 'worktree',
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        chatId: summary.chatId,
        unread,
      };
      // Told first, so the chat on screen is not re-read while the mark is
      // on its way to the desktop.
      context.onChatUnreadMarked?.(payload);
      void context
        .onSendCommand({
          type: 'portal.chat.set_unread',
          target: { workspaceLocalId, worktreeLocalId },
          payload,
        })
        .catch(noopService);
    },
  };
}

/**
 * Closing a BOUND chat pane must close the chat, not just the pane.
 *
 * The panel strip is the chat strip now, so a bare `closeTab` removed the pane
 * while the chat stayed open on the desktop — reconciliation then re-added the
 * pane on the next pass, and the close silently undid itself. Sending
 * `portal.chat.close_tab` instead makes the chat list authoritative: the
 * summary disappears and reconciliation removes the pane.
 *
 * Streaming chats are protected exactly as the in-panel strip protected them
 * (their close control is hidden there), and a disconnected session cannot
 * close at all.
 */
/**
 * Whether the desktop refuses to close `chatId` (its `closeTab` guards a
 * streaming, queued, delegate-busy or pending-plan chat). One helper, so the
 * strip never offers a close the host refuses.
 */
function chatCloseRefused(
  context: RemoteControlPanelRegistryContext,
  chatId: string,
): boolean {
  return (
    worktreeChatStreaming(context, chatId) ||
    summaryCloseRefused(
      context.state.chatSummaries.find((c) => c.chatId === chatId),
    )
  );
}

function worktreeChatStreaming(
  context: RemoteControlPanelRegistryContext,
  chatId: string,
): boolean {
  return context.state.chatMessages.some(
    (m) =>
      m.scope === 'worktree' &&
      m.worktreeLocalId === context.target.worktreeLocalId &&
      m.localChatId === chatId &&
      (m.status === 'streaming' || m.status === 'pending'),
  );
}

/**
 * A chat the summary says is busy: running (even before its messages load),
 * queued, with live or queued delegates, or with a pending plan exit
 * (`planReview` covers hosts that predate `planExitPending`).
 */
function summaryCloseRefused(
  summary: RemoteControlChatSummaryEntity | undefined,
): boolean {
  return (
    summary?.turnActive === true ||
    (summary?.queuedMessages?.length ?? 0) > 0 ||
    (summary?.backgroundDelegations ?? 0) > 0 ||
    summary?.planExitPending === true ||
    (summary?.planReview ?? null) !== null
  );
}

const CLOSE_STATE_DISABLED = '\u0000disabled';

/**
 * A render-time snapshot of what the desktop refuses to close, as a string,
 * so a memo keyed on it rebuilds the close services only when it changes.
 */
function closeStateKey(context: RemoteControlPanelRegistryContext): string {
  if (context.commandsDisabled) return CLOSE_STATE_DISABLED;
  // One pass over the messages, not one per chat: this runs every render.
  const streaming = new Set<string>();
  for (const m of context.state.chatMessages) {
    if (
      m.scope === 'worktree' &&
      m.worktreeLocalId === context.target.worktreeLocalId &&
      (m.status === 'streaming' || m.status === 'pending')
    ) {
      streaming.add(m.localChatId);
    }
  }
  return context.state.chatSummaries
    .filter(
      (summary) =>
        streaming.has(summary.chatId) || summaryCloseRefused(summary),
    )
    .map((summary) => summary.chatId)
    .sort()
    .join('\n');
}

function parseCloseState(key: string): {
  readonly disabled: boolean;
  readonly chatIds: ReadonlySet<string>;
} {
  if (key === CLOSE_STATE_DISABLED)
    return { disabled: true, chatIds: new Set() };
  return {
    disabled: false,
    chatIds: new Set(key === '' ? [] : key.split('\n')),
  };
}

function makeCloseServices(
  readContext: () => RemoteControlPanelRegistryContext,
  noteChatClosing: UseRemoteControlChatPanelsResult['noteChatClosing'],
  checkArchive: (chatIds: string[], archive: () => void) => void,
  /**
   * Closability as of the last render: `canCloseTab` and the `⌄` list's
   * Close N read this, so a summary change re-renders them. The handlers
   * still check the live context when they run.
   */
  renderedCloseState: string,
): {
  canCloseTab: (tab: PanelTabModel) => boolean;
  closeGroup: (layoutKey: string, groupId: string) => void;
  closeTab: (layoutKey: string, groupId: string, panelId: string) => void;
  closeTabs: (layoutKey: string, groupId: string, panelIds: string[]) => void;
} {
  // Read live at call time: these handlers are created ONCE (the shared
  // surface memoizes on their identity), so they must not close over a
  // snapshot of the shell context.
  // The desktop's `closeTab` honours a streaming/queued/pending-plan guard, so
  // a chat matching any of them will REJECT the close. Both the predicate and
  // the handler read this one helper, otherwise the strip offers a control the
  // host refuses (a queued chat looked closable and silently no-opped).
  const closeRefused = (chatId: string): boolean =>
    chatCloseRefused(readContext(), chatId);
  const renderedRefusals = parseCloseState(renderedCloseState);

  const boundChatId = (
    layoutKey: string,
    panelId: string,
  ): string | undefined => {
    const view = getPanelLayoutViewModel(layoutKey);
    for (const group of view?.groups ?? []) {
      const tab = group.tabs.find((t) => t.panelId === panelId);
      if (tab) return remoteControlChatIdFromInstance(tab.instance);
    }
    return undefined;
  };

  const closeOne = (
    layoutKey: string,
    groupId: string,
    panelId: string,
    confirmed = false,
    closingGroupId?: string,
  ): void => {
    const chatId = boundChatId(layoutKey, panelId);
    if (chatId === undefined) {
      closeRemoteControlTabKeepingChat(
        layoutKey,
        groupId,
        panelId,
        readContext().effectiveWorktreeChatId,
      );
      return;
    }
    const context = readContext();
    if (context.commandsDisabled || closeRefused(chatId)) return;
    if (!confirmed) {
      checkArchive([chatId], () =>
        closeOne(layoutKey, groupId, panelId, true, closingGroupId),
      );
      return;
    }
    // Told apart from a chat list that merely empties: only this close may
    // swap a worktree's last tab for its unbound pane (`useRemoteControlChatPanels`).
    const cancelClosing = noteChatClosing(chatId, closingGroupId);
    void context
      .onSendCommand(
        buildRemoteControlChatCloseTabCommand({
          workspaceLocalId: context.target.workspaceLocalId,
          worktreeLocalId: context.target.worktreeLocalId,
          chatId,
        }),
      )
      .then((result) => {
        if (result.error !== undefined) cancelClosing();
      }, cancelClosing);
  };

  /**
   * Closes `panelIds` after one schedule check covering their closable chats.
   * Nothing closes until the check settles, so Cancel keeps every pane. Only
   * the chats the check covered close as confirmed; a chat that was busy then
   * goes through `closeOne`'s own guard and check.
   */
  const closeChecked = (
    layoutKey: string,
    groupId: string,
    panelIds: readonly string[],
    scope: 'tabs' | 'group' = 'tabs',
  ): void => {
    const unbound = panelIds.filter(
      (panelId) => boundChatId(layoutKey, panelId) === undefined,
    );
    const checked = new Map<string, string>();
    for (const panelId of panelIds) {
      const chatId = boundChatId(layoutKey, panelId);
      if (chatId !== undefined && !closeRefused(chatId))
        checked.set(panelId, chatId);
    }
    checkArchive([...checked.values()], () => {
      for (const panelId of panelIds) {
        if (unbound.includes(panelId)) continue;
        const chatId = boundChatId(layoutKey, panelId);
        // Confirmed only for the chat the check covered on this pane.
        closeOne(
          layoutKey,
          groupId,
          panelId,
          chatId !== undefined && checked.get(panelId) === chatId,
          scope === 'group' ? groupId : undefined,
        );
      }
      if (unbound.length > 0) {
        usePanelLayoutStore.getState().closeTabs(layoutKey, groupId, unbound);
      }
      if (scope === 'group' && panelIds.length === 0)
        usePanelLayoutStore.getState().closeGroup(layoutKey, groupId);
    });
  };

  return {
    // Mirrors exactly what `closeOne` will do, so the strip never renders an
    // enabled close control that silently no-ops (round-four finding).
    canCloseTab: (tab: PanelTabModel): boolean => {
      const chatId = remoteControlChatIdFromInstance(tab.instance);
      if (chatId === undefined) return true;
      return (
        !renderedRefusals.disabled && !renderedRefusals.chatIds.has(chatId)
      );
    },
    // Closing a GROUP removed its panes while the chats stayed live, so
    // reconciliation promptly recreated them in another group. Closing the
    // chats is what the user meant; unbound panes fall through to the store.
    closeGroup: (layoutKey: string, groupId: string): void => {
      const view = getPanelLayoutViewModel(layoutKey);
      const group = view?.groups.find((g) => g.groupId === groupId);
      const tabs = group?.tabs ?? [];
      // A side group can show pins from other chats. Let the shared
      // layout store retain those tabs when closing the group.
      if (
        tabs.every(
          (tab) => remoteControlChatIdFromInstance(tab.instance) === undefined,
        )
      ) {
        usePanelLayoutStore.getState().closeGroup(layoutKey, groupId);
        return;
      }
      // Mixed groups still need the chat guards and schedule confirmation.
      closeChecked(
        layoutKey,
        groupId,
        tabs.map((t) => t.panelId),
        'group',
      );
    },
    closeTab: closeOne,
    closeTabs: (layoutKey, groupId, panelIds): void => {
      // Unbound panes still close as a batch; bound ones each go through the
      // chat-close command so none of them skips the guards above.
      closeChecked(layoutKey, groupId, panelIds);
    },
  };
}

function makeRenderAddTabMenuService(
  workspaceType: ActivityWorkspaceType | undefined,
  activitySectionIds: readonly string[] | undefined,
  taskSummary: boolean | undefined,
  workspaceLocalId: string,
  providerQuotasEnabled: boolean,
  onCreateChat: (groupId: string) => void,
  onCreateTerminal:
    | ((worktreeKey: string, groupId: string) => void)
    | undefined,
): (props: PanelAddTabMenuRenderProps) => ReactNode {
  return function renderAddTabMenuService(
    props: PanelAddTabMenuRenderProps,
  ): ReactNode {
    return (
      <RemoteControlPanelAddTabMenu
        {...props}
        workspaceType={workspaceType}
        activitySectionIds={activitySectionIds}
        taskSummary={taskSummary}
        workspaceLocalId={workspaceLocalId}
        providerQuotasEnabled={providerQuotasEnabled}
        onCreateTerminal={
          onCreateTerminal
            ? () => onCreateTerminal(props.worktreeKey, props.groupId)
            : undefined
        }
        onCreateChat={() => onCreateChat(props.groupId)}
      />
    );
  };
}

/** Use the existing grid groups, including saved custom positions. */
function WorktreePanelControls({
  persistence,
  worktreeKey,
  worktreeId,
  terminalEnabled,
  children,
}: {
  readonly persistence: ReturnType<
    typeof createRemoteControlPanelLayoutPersistence
  >;
  readonly worktreeKey: string;
  readonly worktreeId: string;
  readonly terminalEnabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const workspace = useWorktreeActivity(worktreeId);
  const layout = usePanelLayoutStore((state) =>
    workspace ? state.layouts[worktreeKey] : undefined,
  );
  const groups = layout?.groups ?? {};
  const find = (kind: PanelKind): string | undefined =>
    Object.keys(groups).find((id) =>
      groups[id]?.tabs.some((tab) => tab.kind === kind),
    );
  const chatGroup = find('chat');
  const chat = chatGroup ?? layout?.activeGroupId ?? 'group-chat';
  const side = find('file-explorer');
  const terminal = terminalEnabled ? find('terminal') : undefined;
  const activity = find('activity-section');
  useWorkspaceDrawers(
    worktreeKey,
    chatGroup && !layout?.maximizedGroupId ? layout?.revision : undefined,
    side !== chat ? side : undefined,
    terminal !== chat ? terminal : undefined,
    activity !== chat ? activity : undefined,
  );
  if (!workspace || !layout)
    return (
      <WorkspaceChrome.Provider value={null}>
        {children}
      </WorkspaceChrome.Provider>
    );
  const anchor =
    layout.maximizedGroupId ??
    (groups[chat]?.collapsed ? layout.activeGroupId : chat) ??
    chat;
  const option = (kind: 'activity-section' | 'terminal' | 'file-explorer') => {
    const id = find(kind);
    const group = id ? groups[id] : undefined;
    const target = group?.tabs.find((tab) => tab.kind === kind);
    const shown =
      !!target && group?.activePanelId === target.panelId && !group?.collapsed;
    const toggle = (): void => {
      if (!shown || !id) {
        openWorkspacePanel(worktreeKey, kind);
        return;
      }
      const store = usePanelLayoutStore.getState();
      if (layout.maximizedGroupId)
        store.maximizeGroup(worktreeKey, layout.maximizedGroupId, false);
      if (id !== chat) store.collapseGroup(worktreeKey, id);
      else {
        const chatTab = group?.tabs.find((tab) => tab.kind === 'chat');
        if (chatTab) store.selectTab(worktreeKey, id, chatTab.panelId);
      }
    };
    return { shown, toggle };
  };
  const options: WorkspacePanelOptions = {
    activity: option('activity-section'),
    side: option('file-explorer'),
    ...(terminalEnabled ? { terminal: option('terminal') } : {}),
  };
  return (
    <WorkspaceChrome.Provider
      value={{
        groupId: anchor,
        toggles: <WorkspacePanelToggles {...options} />,
        layouts: {
          scope: worktreeKey,
          saveHint: 'Save for this worktree in this browser',
          applyWarning:
            'Panels outside this layout will close. File previews will need to be reopened.',
          previous: {
            label: 'Previous layout',
            read: async () => (persistence.hasSavedLayout() ? 'saved' : null),
          },
          selection: persistence.named.selection,
          list: persistence.named.list,
          save: (name) => persistence.saveCurrentLayout(worktreeKey, name),
          rename: persistence.named.rename,
          remove: persistence.named.remove,
          apply: async (target) => persistence.applyLayout(worktreeKey, target),
        },
      }}
    >
      {children}
    </WorkspaceChrome.Provider>
  );
}

export function RemoteControlPanelGrid({
  context,
  tabStripAccessory,
  hostVisible,
}: {
  readonly context: RemoteControlPanelRegistryContext;
  /** Host-owned control rendered at the right edge of each chat group strip. */
  readonly tabStripAccessory?: ReactNode;
  /**
   * Whether the page shows the grid: false while a center overlay or another
   * view covers it, as desktop's host reports under its page-like overlays.
   */
  readonly hostVisible: boolean;
}): JSX.Element {
  // Classification of the grid's workspace, so persisted layouts and the add
  // menu expose exactly the activity cards the rail renders (CAN-2337).
  const workspaceType = context.state.workspaces.find(
    (workspace) => workspace.localId === context.target.workspaceLocalId,
  )?.type;
  // The sections the target's client implements. A repository project's type
  // shows every card; its client's allowlist is what trims the grid to the
  // cards it can back (REG-3022).
  const { activitySectionIds, taskSummary } = context;
  const persistence = useMemo(
    () =>
      createRemoteControlPanelLayoutPersistence(
        {
          sessionId: context.sessionId,
          workspaceLocalId: context.target.workspaceLocalId,
          worktreeLocalId: context.target.worktreeLocalId,
        },
        undefined,
        workspaceType,
        activitySectionIds,
        taskSummary,
      ),
    [
      context.sessionId,
      context.target.workspaceLocalId,
      context.target.worktreeLocalId,
      workspaceType,
      activitySectionIds,
      taskSummary,
    ],
  );
  const noteWorktreeChatCreated = useOnboardingTipsStore(
    (state) => state.noteWorktreeChatCreated,
  );
  const worktreeKey = remoteControlPanelWorktreeKey({
    sessionId: context.sessionId,
    workspaceLocalId: context.target.workspaceLocalId,
    worktreeLocalId: context.target.worktreeLocalId,
  });
  useRemoteControlPanelShortcuts(worktreeKey, context.terminalEnabled);
  useEffect(
    () => persistence.subscribe(worktreeKey),
    [persistence, worktreeKey],
  );

  // Chat ⇄ panel binding (CAN-2519): one panel per chat, so the panel tab
  // strip IS the chat strip — the desktop model.
  // Ordering comes from `selectWorktreeChatSummaries`, the SAME canonical sort
  // the in-panel strip used (explicit `order`, then `createdAt`, then chatId).
  // Reading `chatSummaries` raw put the panel strip in delta-arrival order, so
  // the tabs disagreed with desktop and with the strip this replaces.
  // Holds the just-created chat until the desktop projects its summary. Without
  // it the handler selected an id with no panel behind it, so the selection
  // pointed at nothing until the delta landed (round-four finding).
  const [pendingCreatedChat, setPendingCreatedChat] = useState<
    { chatId: string; title: string; worktreeKey: string } | undefined
  >(undefined);

  const worktreeChatSummaries = useMemo(
    () =>
      selectWorktreeChatSummaries(
        context.state,
        context.target.worktreeLocalId,
      ).filter(
        (summary) =>
          summary.workspaceLocalId === context.target.workspaceLocalId,
      ),
    [
      context.state,
      context.target.workspaceLocalId,
      context.target.worktreeLocalId,
    ],
  );
  const chatPanelSummaries = useMemo(
    () =>
      worktreeChatSummaries.map((summary) => ({
        chatId: summary.chatId,
        // Mirrors both the in-panel strip this replaces and the desktop's
        // bound-tab label.
        title: chatTabLabel(summary),
      })),
    [worktreeChatSummaries],
  );
  // Chats waiting on an unanswered question (CAN-4957). Answered entries stay
  // projected and dismissed ones are removed, so only an unanswered entry
  // waits. The tab shows the shared question marker for these.
  const questionChatIds = useMemo(
    () =>
      new Set(
        worktreeChatSummaries
          .filter(summaryHasUnansweredQuestion)
          .map((summary) => summary.chatId),
      ),
    [worktreeChatSummaries],
  );

  // Chats whose plan waits for the user's review, as the composer's plan
  // review card reads it. It outranks every state but a question.
  const planReviewChatIds = useMemo(
    () =>
      new Set(
        worktreeChatSummaries
          .filter((summary) => summary.planReview != null)
          .map((summary) => summary.chatId),
      ),
    [worktreeChatSummaries],
  );

  // Chats with output the user hasn't viewed, local read receipts applied as
  // the tab menu's read state does. The tab's glyph shows the unread dot.
  const worktreeChatReadReceipts = context.worktreeChatReadReceipts;
  const unreadChatIds = useMemo(
    () =>
      new Set(
        worktreeChatSummaries
          .filter((summary) => {
            const [chat] = applyRemoteControlChatReadReceipts(
              webWorktreeReadStateChats([summary]),
              worktreeChatReadReceipts ?? NO_READ_RECEIPTS,
            );
            return chat?.hasUnread === true;
          })
          .map((summary) => summary.chatId),
      ),
    [worktreeChatSummaries, worktreeChatReadReceipts],
  );

  // Drop the placeholder as soon as the real summary arrives, so the title and
  // ordering come from the host rather than sticking on "New chat".
  // Clear the placeholder only once the REAL summary exists — clearing it on
  // the accepted command dropped the pane before projection landed, so the new
  // chat blinked out. Render-phase adjustment rather than an effect: a
  // setState inside an effect trips the cascading-render rule.
  if (
    pendingCreatedChat &&
    (pendingCreatedChat.worktreeKey !== worktreeKey ||
      chatPanelSummaries.some((c) => c.chatId === pendingCreatedChat.chatId))
  ) {
    setPendingCreatedChat(undefined);
  }

  const chatPanelsWithPending = useMemo(() => {
    if (!pendingCreatedChat || pendingCreatedChat.worktreeKey !== worktreeKey) {
      return chatPanelSummaries;
    }
    if (
      chatPanelSummaries.some((c) => c.chatId === pendingCreatedChat.chatId)
    ) {
      return chatPanelSummaries;
    }
    return [
      ...chatPanelSummaries,
      { chatId: pendingCreatedChat.chatId, title: pendingCreatedChat.title },
    ];
  }, [chatPanelSummaries, pendingCreatedChat, worktreeKey]);
  const worktreeListed = context.state.worktrees.some(
    (worktree) =>
      worktree.localId === context.target.worktreeLocalId &&
      worktree.workspaceLocalId === context.target.workspaceLocalId,
  );
  const { noteChatClosing } = useRemoteControlChatPanels({
    worktreeKey,
    chats: chatPanelsWithPending,
    activeChatId: context.effectiveWorktreeChatId,
    requestedChatId: context.requestedWorktreeChatId,
    onChatActivated: context.onSelectedChatIdChange ?? noopChatActivated,
    worktreeListed,
  });

  // Chat-tab chrome (CAN-2519). With one panel per chat the PANEL tab is the
  // chat tab, so it must carry the same leading glyph the in-panel strip used
  // to: a spinner while the turn streams, otherwise the provider logo (amber
  // while unread). The generic per-kind chat bubble drops that identity, which
  // is what the desktop shows and what the portal regressed to.
  const chatProviderByChatId = useMemo(() => {
    const byId = new Map<string, string | undefined>();
    for (const summary of context.state.chatSummaries) {
      if (summary.scope !== 'worktree') continue;
      byId.set(summary.chatId, summary.providerType);
    }
    return byId;
  }, [context.state.chatSummaries]);

  // Streaming is derived from live messages, exactly as the in-panel strip
  // derived its `streamingChatIds` — the summary carries no turn status.
  const streamingChatIds = useMemo(() => {
    const streaming = new Set<string>();
    for (const message of context.state.chatMessages) {
      if (
        message.scope === 'worktree' &&
        message.worktreeLocalId === context.target.worktreeLocalId &&
        (message.status === 'streaming' || message.status === 'pending')
      ) {
        streaming.add(message.localChatId);
      }
    }
    return streaming;
  }, [context.state.chatMessages, context.target.worktreeLocalId]);

  // Live background tasks per chat, from the summaries: a cloud chat's from
  // Core's task rows (CAN-4050), a paired desktop's from its turn state.
  const backgroundTasksByChatId = useMemo(() => {
    const byId = new Map<string, number>();
    for (const summary of context.state.chatSummaries) {
      if (summary.scope !== 'worktree') continue;
      if ((summary.backgroundTasks ?? 0) > 0)
        byId.set(summary.chatId, summary.backgroundTasks ?? 0);
    }
    return byId;
  }, [context.state.chatSummaries]);

  const renderTabIcon = useCallback(
    (tab: PanelTabModel): ReactNode => {
      const chatId = remoteControlChatIdFromInstance(tab.instance);
      if (!chatId || !chatProviderByChatId.has(chatId)) {
        return iconForKind(tab.kind);
      }
      return (
        <RemoteControlChatTabLeadingContent
          chatId={chatId}
          provider={chatProviderByChatId.get(chatId) ?? ''}
          streaming={streamingChatIds.has(chatId)}
          question={questionChatIds.has(chatId)}
          planReview={planReviewChatIds.has(chatId)}
          unread={unreadChatIds.has(chatId)}
          backgroundTasks={backgroundTasksByChatId.get(chatId) ?? 0}
        />
      );
    },
    [
      backgroundTasksByChatId,
      chatProviderByChatId,
      planReviewChatIds,
      questionChatIds,
      streamingChatIds,
      unreadChatIds,
    ],
  );

  // Mints the chat id browser-side exactly as the in-panel `+` did, so the
  // desktop projects a matching `chat_summary` and reconciliation binds a pane
  // to it on the next pass.
  // `context` is rebuilt every shell render; the shared surface memoizes on
  // handler identity, so the handlers read the live context through a ref and
  // are themselves created once.
  const contextRef = useRef(context);
  // Written in a layout effect: assigning a ref during render is a
  // React-compiler violation, while a passive effect would leave promise
  // callbacks a post-commit window in which they could read the prior target.
  useLayoutEffect(() => {
    contextRef.current = context;
  });
  const contextRefCurrent = useCallback(
    (): RemoteControlPanelRegistryContext => contextRef.current,
    [],
  );

  const handleCreateChat = useCallback(
    (groupId: string): void => {
      const live = contextRef.current;
      if (live.commandsDisabled) return;
      // The command carries the BARE uuid, but a cloud workspace projects its
      // chat summaries under `cloud:<uuid>`. Selecting the bare id there meant
      // reconciliation could never match the chat just created.
      const chatId = crypto.randomUUID();
      const selectionId = isCloudLocalId(live.target.workspaceLocalId)
        ? `${CLOUD_ID_PREFIX}${chatId}`
        : chatId;
      const originatingTarget = live.target;
      const previousSelection = live.effectiveWorktreeChatId;

      // Select immediately. Creation alone leaves an explicitly-selected existing
      // chat winning the derivation, so the new chat opened in the BACKGROUND —
      // the `+` appeared to do nothing until the user clicked the new tab.
      setPendingCreatedChat({
        chatId: selectionId,
        title: 'New chat',
        worktreeKey,
      });
      // Bind before the inventory sweep so a split or mixed group keeps the
      // requested chat, even if a different group contains the default chat.
      const panelId = remoteControlChatPanelId(selectionId);
      usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'chat', {
        panelId,
        instance: { chatTabId: selectionId },
        title: 'New chat',
        openFirstChatPanel: true,
      });
      live.onSelectedChatIdChange(selectionId);

      const rollback = (commandId?: string): void => {
        setPendingCreatedChat((pending) =>
          pending?.chatId === selectionId ? undefined : pending,
        );
        // An empty server inventory is also a possible cold load, so its
        // reconciliation cannot dispose a failed optimistic first panel.
        const store = usePanelLayoutStore.getState();
        const group = store.layouts[worktreeKey]?.viewModel.groups.find((g) =>
          g.tabs.some((t) => t.panelId === panelId),
        );
        if (group) store.closeTab(worktreeKey, group.groupId, panelId);
        const after = contextRef.current;
        if (
          after.target.workspaceLocalId !==
            originatingTarget.workspaceLocalId ||
          after.target.worktreeLocalId !== originatingTarget.worktreeLocalId
        ) {
          return;
        }
        const liveChats = selectWorktreeChatSummaries(
          after.state,
          after.target.worktreeLocalId,
        );
        const rollbackChatId = liveChats.some(
          (summary) => summary.chatId === previousSelection,
        )
          ? previousSelection
          : liveChats[0]?.chatId;
        if (commandId !== undefined && rollbackChatId !== undefined) {
          after.onRetargetCreditRecovery?.(commandId, rollbackChatId);
        }
        // Only roll back OUR optimistic pick; the user may have moved on.
        if (after.effectiveWorktreeChatId !== selectionId) return;
        after.onSelectedChatIdChange(rollbackChatId, { automatic: true });
      };

      const creation = live.onSendCommand(
        buildRemoteControlChatCreateTabCommand({
          workspaceLocalId: live.target.workspaceLocalId,
          worktreeLocalId: live.target.worktreeLocalId,
          chatId,
          ...(previousSelection === undefined
            ? {}
            : { creditRecoveryChatId: previousSelection }),
        }),
      );
      if (!isCloudLocalId(live.target.workspaceLocalId))
        noteWorktreeChatCreated(
          {
            chatId,
            workspaceLocalId: live.target.workspaceLocalId,
            worktreeLocalId: live.target.worktreeLocalId,
          },
          creation.then(
            (result) => result?.error === undefined,
            () => false,
          ),
        );
      void creation
        .then((result) => {
          // A RESOLVED envelope can still carry an error; that is a failed create
          // too, and it used to strand the view on a chat that never existed.
          if (result?.error !== undefined) {
            rollback(result.commandId);
            return;
          }
        })
        // Consume the rejection. Rethrowing from a floated promise produced an
        // unhandled rejection instead of surfacing anything.
        .catch(() => {
          rollback();
        });
    },
    [worktreeKey, noteWorktreeChatCreated],
  );

  // `handleCreateChat` reads the live context through a ref, and the compiler
  // treats handing any ref-reading function to a memo factory as a render-time
  // ref access. The read itself only happens inside the event callback, after
  // commit. The ref exists because the shared surface memoizes on handler
  // identity — see the "keeps the add-tab menu renderer stable" test, which
  // fails if these churn with every shell re-render.
  const renderAddTabMenu = useMemo(
    () =>
      makeRenderAddTabMenuService(
        workspaceType,
        activitySectionIds,
        taskSummary,
        context.target.workspaceLocalId,
        context.providerQuotasEnabled === true,
        // eslint-disable-next-line react-hooks/refs -- the ref read happens inside the event callback, after commit
        handleCreateChat,
        context.terminalEnabled ? createCloudTerminalPanel : undefined,
      ),
    [
      workspaceType,
      activitySectionIds,
      taskSummary,
      context.target.workspaceLocalId,
      handleCreateChat,
      context.terminalEnabled,
      context.providerQuotasEnabled,
    ],
  );

  // `context` is rebuilt by the shell every render, so `services` identity
  // changes with it — but every field the shared surface's internal memos key
  // on (close/pop-out/activation handlers) is module-stable above, so those
  // memo boundaries hold regardless. Only `renderPanelContent` legitimately
  // tracks the live context.
  // Built through a callback rather than by passing `contextRef` into a memo:
  // handing the ref OBJECT to a factory during render is what the compiler
  // rejects, while reading `.current` inside a callback body (which only runs
  // after commit) is the sanctioned pattern.
  const readArchiveTarget = useCallback((): ArchiveScheduleCheckTarget => {
    const current = contextRefCurrent();
    return {
      sessionId: current.sessionId,
      workspaceLocalId: current.target.workspaceLocalId,
      worktreeLocalId: current.target.worktreeLocalId,
    };
  }, [contextRefCurrent]);
  const archiveCheck = useArchiveScheduleCheck(
    readArchiveTarget,
    JSON.stringify([
      context.sessionId,
      context.target.workspaceLocalId,
      context.target.worktreeLocalId,
    ]),
  );
  const checkArchive = archiveCheck.checkArchive;
  const renderedCloseState = closeStateKey(context);
  const closeServices = useMemo(
    () =>
      makeCloseServices(
        // eslint-disable-next-line react-hooks/refs -- the ref read happens inside the service callbacks, after commit
        contextRefCurrent,
        noteChatClosing,
        checkArchive,
        renderedCloseState,
      ),
    [checkArchive, contextRefCurrent, noteChatClosing, renderedCloseState],
  );
  const chatReadStateServices = useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs -- the ref read happens inside the service callbacks, after commit
      makeChatReadStateServices(contextRefCurrent),
    [contextRefCurrent],
  );
  // Cloud chat hosts have no desktop read state to mark.
  const chatReadStateEnabled =
    context.chatSetUnreadEnabled === true &&
    !context.commandsDisabled &&
    !isCloudLocalId(context.target.workspaceLocalId);
  const terminalCustomNames = useTerminalStore(
    (state) => state.terminalCustomNames,
  );
  const terminalRename = useTerminalRename(
    context.target.workspaceLocalId,
    context.target.worktreeLocalId,
  );
  const openTerminalRename = terminalRename.open;
  const getTabTitle = useCallback(
    (tab: PanelTabModel): string => {
      const terminalId =
        tab.kind === 'terminal' ? tab.instance?.terminalId : undefined;
      return (
        (terminalId && terminalCustomNames[terminalId]) ||
        remoteControlPanelTabTitle(tab)
      );
    },
    [terminalCustomNames],
  );
  // The pane that stands in until a worktree's chats are read names no chat
  // yet: a measured bar holds its label until the chats replace it.
  const chatListLoading =
    selectWorktreeChatListStatus(
      context.state,
      context.target.workspaceLocalId,
      context.target.worktreeLocalId,
    ) === 'loading';
  // The chat states the tab's icon slot shows, which the tab bar hides from
  // assistive technology, so the label (or a pinned tab's status) names them.
  const chatTabStatuses = useCallback(
    (chatId: string): string[] =>
      [
        // The spinner shows while the chat streams, unless a needs-input dot
        // outranks it.
        streamingChatIds.has(chatId) &&
        !questionChatIds.has(chatId) &&
        !planReviewChatIds.has(chatId)
          ? 'running'
          : null,
        questionChatIds.has(chatId) ? 'question waiting' : null,
        !questionChatIds.has(chatId) && planReviewChatIds.has(chatId)
          ? 'plan waiting for review'
          : null,
        unreadChatIds.has(chatId) ? 'unread' : null,
      ].filter((state) => state !== null),
    [planReviewChatIds, questionChatIds, streamingChatIds, unreadChatIds],
  );
  const renderTabLabel = useCallback(
    (tab: PanelTabModel): ReactNode => {
      const chatId =
        tab.kind === 'chat'
          ? remoteControlChatIdFromInstance(tab.instance)
          : undefined;
      if (chatListLoading && tab.kind === 'chat' && chatId === undefined) {
        return <PanelTabLabelSkeleton label="Loading chats" />;
      }
      const states = chatId === undefined ? [] : chatTabStatuses(chatId);
      return states.length > 0 ? (
        <>
          {getTabTitle(tab)}
          <span className="sr-only">, {states.join(', ')}</span>
        </>
      ) : (
        getTabTitle(tab)
      );
    },
    [chatListLoading, chatTabStatuses, getTabTitle],
  );
  const renderTabTrailing = useCallback(
    (tab: PanelTabModel): ReactNode => {
      const terminalId =
        tab.kind === 'terminal' ? tab.instance?.terminalId : undefined;
      if (terminalId) {
        return (
          <TerminalPanelTabState
            projectId={context.target.workspaceLocalId}
            worktreeId={context.target.worktreeLocalId}
            terminalId={terminalId}
          />
        );
      }
      return null;
    },
    [context.target.workspaceLocalId, context.target.worktreeLocalId],
  );
  const renderTabAccessibleStatus = useCallback(
    (tab: PanelTabModel): ReactNode => {
      const chatId =
        tab.kind === 'chat'
          ? remoteControlChatIdFromInstance(tab.instance)
          : undefined;
      if (chatId === undefined) return null;
      // A pinned tab shows no label, so its status names every state.
      const states = chatTabStatuses(chatId);
      if (states.length === 0) return null;
      const text = states.join(', ');
      return text.charAt(0).toUpperCase() + text.slice(1);
    },
    [chatTabStatuses],
  );
  const appName = useBrand().displayName;
  const panelErrorHost = useMemo(
    () => createPanelErrorHost(appName),
    [appName],
  );
  const services = useMemo<PanelGridSurfaceServices>(
    () => ({
      renderPanelContent: (props): ReactNode =>
        renderRemoteControlPanelContent(props, context),
      panelErrorHost,
      renderTabIcon,
      renderCollapsedTabIcon: renderTabIcon,
      renderTabLabel,
      getTabTitle,
      renderTabTooltip: renderTabTooltipService,
      renderTabTrailing,
      renderTabAccessibleStatus,
      // The desktop's tab rows: tabs shrink to a square, then the row
      // scrolls, with the ⌄ list of every tab after it.
      tabStyle: 'fill',
      ensureLayout: persistence.ensureLayout,
      activateBoundBrowserPanel: noopService,
      onBrowserViewBoundsInvalidated: noopService,
      onPopOutGroup: noopService,
      onCloseTab: closeServices.closeTab,
      onCloseTabs: closeServices.closeTabs,
      canCloseTab: closeServices.canCloseTab,
      onCloseGroup: closeServices.closeGroup,
      onRenameTerminal: context.terminalEnabled
        ? openTerminalRename
        : undefined,
      ...(chatReadStateEnabled ? chatReadStateServices : {}),
      renderAddTabMenu,
      onAddTabClick: handleCreateChat,
      onQuickAddPanel: context.terminalEnabled
        ? (kind, groupId) => {
            if (kind === 'terminal')
              createCloudTerminalPanel(worktreeKey, groupId);
          }
        : undefined,
      onSelectPanel: context.terminalEnabled
        ? requestSelectedTerminalPanelFocus
        : undefined,
      onExpandGroup: context.terminalEnabled
        ? requestSelectedTerminalPanelFocus
        : undefined,
      tabStripAccessoryForGroup:
        tabStripAccessory === undefined
          ? undefined
          : (group) =>
              group.tabs.some((tab) => tab.kind === 'chat')
                ? tabStripAccessory
                : undefined,
    }),
    [
      context,
      chatReadStateEnabled,
      chatReadStateServices,
      closeServices,
      getTabTitle,
      openTerminalRename,
      renderTabLabel,
      panelErrorHost,
      persistence.ensureLayout,
      renderAddTabMenu,
      handleCreateChat,
      renderTabIcon,
      renderTabTrailing,
      renderTabAccessibleStatus,
      tabStripAccessory,
      worktreeKey,
    ],
  );

  const addMenuExcludeKinds = useMemo(
    () =>
      excludedPanelKinds(
        context.terminalEnabled === true,
        context.providerQuotasEnabled === true,
      ),
    [context.terminalEnabled, context.providerQuotasEnabled],
  );

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1"
      data-testid="remote-control-panel-grid"
    >
      <WorktreePanelControls
        persistence={persistence}
        worktreeKey={worktreeKey}
        worktreeId={context.target.worktreeLocalId}
        terminalEnabled={context.terminalEnabled === true}
      >
        <PanelGridSurface
          projectId={remoteControlPanelProjectId({
            sessionId: context.sessionId,
            workspaceLocalId: context.target.workspaceLocalId,
            worktreeLocalId: context.target.worktreeLocalId,
          })}
          worktreeId={context.target.worktreeLocalId}
          hostState={{ viewModeReady: true, visible: hostVisible }}
          includeAuxWindowContent={false}
          addMenuExcludeKinds={addMenuExcludeKinds}
          auxLayoutKeys={[]}
          services={services}
        />
      </WorktreePanelControls>
      {terminalRename.dialog}
      {archiveCheck.dialog}
    </div>
  );
}

/**
 * A chat tab's glyph, matching the bar it sits in: in the fill tab row the
 * shared chat icon, running spinner or unread dot (as on desktop); in a
 * collapsed group's icon strip the spinner or the chat's provider glyph. A
 * waiting question outranks them all, in both, so every chat state shows in
 * this one slot.
 */
export function RemoteControlChatTabLeadingContent({
  chatId,
  provider,
  streaming,
  question,
  planReview,
  unread,
  backgroundTasks,
}: {
  readonly chatId: string;
  readonly provider: string;
  readonly streaming: boolean;
  readonly question: boolean;
  readonly planReview: boolean;
  readonly unread: boolean;
  readonly backgroundTasks: number;
}): JSX.Element {
  const fill = usePanelTabStyle() === 'fill';
  // The tab bar reads it to dot ⌄ while this tab is out of view.
  const unreadProps = unread ? { [PANEL_TAB_UNREAD_ATTRIBUTE]: true } : {};
  if (question && fill) {
    // A waiting question outranks every other state: the user is what the
    // chat needs. A fill tab shows the orange needs-input dot, as on desktop.
    return (
      <PanelChatTabAttentionGlyph
        label="Question waiting"
        data-testid={`panel-tab-question-${chatId}`}
        {...unreadProps}
      />
    );
  }
  if (question) {
    // A waiting question outranks every other state: the user is what the
    // chat needs.
    return (
      <span className="inline-flex shrink-0 items-center" {...unreadProps}>
        <PanelChatTabQuestionMarker chatId={chatId} />
      </span>
    );
  }
  if (planReview) {
    // A plan waiting for review needs the user too, so it shows the orange
    // needs-input dot desktop's fill tabs use.
    return (
      <PanelChatTabAttentionGlyph
        label="Plan waiting for review"
        data-testid={`panel-tab-plan-review-${chatId}`}
        {...unreadProps}
      />
    );
  }
  if (backgroundTasks > 0 && !streaming) {
    // Background work alone. Closing a tab never ends a cloud chat's tasks,
    // so the tab stays closable.
    return (
      <PanelChatTabBackgroundGlyph
        backgroundTasks={backgroundTasks}
        fill={fill}
        unread={fill && unread}
        data-testid={`panel-tab-background-${chatId}`}
        {...unreadProps}
      />
    );
  }
  if (fill) {
    // Unread shows here, on the tab's left, as on desktop.
    return (
      <PanelFillChatTabGlyph
        busy={streaming}
        unread={unread}
        {...unreadProps}
      />
    );
  }
  if (streaming) {
    return (
      <span {...{ [PANEL_TAB_BUSY_ATTRIBUTE]: 'true' }}>
        <ThinkingSpinner tone="accent" className="shrink-0" />
      </span>
    );
  }
  // The shared dispatch, not the portal-local copy: it covers the same
  // glyphs and additionally handles the `anthropic`/`openai` aliases.
  return (
    <ModelProviderIcon
      provider={provider}
      size="xs"
      tone="secondary"
      aria-hidden
      className="shrink-0"
    />
  );
}

export function remoteControlPanelTabTitle(tab: PanelTabModel): string {
  if (tab.kind === 'automations') {
    const title = automationsPanelTabTitle(
      tab.title ?? '',
      tab.instance?.variant,
    );
    if (title !== undefined) return title;
  }
  // The layout view-model pre-fills `title` with the raw kind id when a tab
  // has no explicit title, so a kind-equal title means "untitled" — render
  // the canonical label instead (file tabs carry their real file title).
  if (tab.title && tab.title !== tab.kind) return tab.title;
  return titleForKind(tab.kind);
}
