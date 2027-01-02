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
import {
  FILES_ONLY_EXCLUDED_KINDS,
  FILES_ONLY_PANE_MESSAGE,
} from '@/lib/remote-control/files-only-computer';
import { PairedChatNotice } from '@/components/chat/paired-chat-notice';
import { useRunningPairedChatIds } from '@/components/chat/paired-chat-thread';
import { useFilesOnlyTarget } from './use-files-only-target';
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
  Notice,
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
  filesOnly: boolean,
): readonly PanelKind[] {
  return [
    ...(filesOnly ? FILES_ONLY_EXCLUDED_KINDS : []),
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

function renderTabTooltipService(): ReactNode | null {
  return null;
}

interface TerminalPanelTabStateProps {
  projectId: string;
  worktreeId: string;
  terminalId: string;
}

function terminalActivityWorktreeKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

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

function closeStateKey(context: RemoteControlPanelRegistryContext): string {
  if (context.commandsDisabled) return CLOSE_STATE_DISABLED;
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
  renderedCloseState: string,
): {
  canCloseTab: (tab: PanelTabModel) => boolean;
  closeGroup: (layoutKey: string, groupId: string) => void;
  closeTab: (layoutKey: string, groupId: string, panelId: string) => void;
  closeTabs: (layoutKey: string, groupId: string, panelIds: string[]) => void;
} {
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
    canCloseTab: (tab: PanelTabModel): boolean => {
      const chatId = remoteControlChatIdFromInstance(tab.instance);
      if (chatId === undefined) return true;
      return (
        !renderedRefusals.disabled && !renderedRefusals.chatIds.has(chatId)
      );
    },
    closeGroup: (layoutKey: string, groupId: string): void => {
      const view = getPanelLayoutViewModel(layoutKey);
      const group = view?.groups.find((g) => g.groupId === groupId);
      const tabs = group?.tabs ?? [];
      if (
        tabs.every(
          (tab) => remoteControlChatIdFromInstance(tab.instance) === undefined,
        )
      ) {
        usePanelLayoutStore.getState().closeGroup(layoutKey, groupId);
        return;
      }
      closeChecked(
        layoutKey,
        groupId,
        tabs.map((t) => t.panelId),
        'group',
      );
    },
    closeTab: closeOne,
    closeTabs: (layoutKey, groupId, panelIds): void => {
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

function WorktreePanelControls({
  persistence,
  worktreeKey,
  worktreeId,
  terminalEnabled,
  filesOnly,
  children,
}: {
  readonly persistence: ReturnType<
    typeof createRemoteControlPanelLayoutPersistence
  >;
  readonly worktreeKey: string;
  readonly worktreeId: string;
  readonly terminalEnabled: boolean;
  readonly filesOnly: boolean;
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
  const side = find('file-explorer');
  const openBeside = Object.keys(groups).find(
    (id) => id !== side && !groups[id]?.collapsed,
  );
  const chat =
    find('chat') ??
    (filesOnly ? (openBeside ?? side) : layout?.activeGroupId) ??
    'group-chat';
  const anchor =
    layout?.maximizedGroupId ??
    (groups[chat]?.collapsed ? layout?.activeGroupId : chat) ??
    chat;
  const terminal = terminalEnabled ? find('terminal') : undefined;
  const activity = find('activity-section');
  useWorkspaceDrawers(
    worktreeKey,
    layout,
    anchor,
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
  const option = (kind: 'activity-section' | 'terminal' | 'file-explorer') => {
    const id = find(kind);
    const group = id ? groups[id] : undefined;
    const target = group?.tabs.find((tab) => tab.kind === kind);
    const shown =
      !!target &&
      group?.activePanelId === target.panelId &&
      !group?.collapsed &&
      (layout.maximizedGroupId ?? id) === id;
    const toggle = (): void => {
      if (!shown || !id) {
        openWorkspacePanel(worktreeKey, kind, filesOnly);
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
    ...(filesOnly ? {} : { activity: option('activity-section') }),
    side: option('file-explorer'),
    ...(terminalEnabled ? { terminal: option('terminal') } : {}),
  };
  const sideToggleIdle = filesOnly && side === chat && options.side.shown;
  return (
    <WorkspaceChrome.Provider
      value={{
        groupId: anchor,
        toggles: sideToggleIdle ? null : <WorkspacePanelToggles {...options} />,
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
  context: hostContext,
  tabStripAccessory,
  hostVisible,
}: {
  readonly context: RemoteControlPanelRegistryContext;
  readonly tabStripAccessory?: ReactNode;
  readonly hostVisible: boolean;
}): JSX.Element {
  const {
    live,
    layout: filesOnly,
    chats: pairedChats,
  } = useFilesOnlyTarget(hostContext);
  const context = useMemo<RemoteControlPanelRegistryContext>(
    () =>
      live
        ? {
            ...hostContext,
            commandsDisabled: true,
            composerNotice: () => <PairedChatNotice readsChats={pairedChats} />,
          }
        : hostContext,
    [hostContext, live, pairedChats],
  );
  const workspaceType = context.state.workspaces.find(
    (workspace) => workspace.localId === context.target.workspaceLocalId,
  )?.type;
  const { activitySectionIds, taskSummary } = context;
  const layoutSectionIds = live && !filesOnly ? undefined : activitySectionIds;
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
        layoutSectionIds,
        taskSummary,
        filesOnly,
        pairedChats,
      ),
    [
      context.sessionId,
      context.target.workspaceLocalId,
      context.target.worktreeLocalId,
      workspaceType,
      layoutSectionIds,
      taskSummary,
      filesOnly,
      pairedChats,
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
        title: chatTabLabel(summary),
      })),
    [worktreeChatSummaries],
  );
  const questionChatIds = useMemo(
    () =>
      new Set(
        worktreeChatSummaries
          .filter(summaryHasUnansweredQuestion)
          .map((summary) => summary.chatId),
      ),
    [worktreeChatSummaries],
  );

  const planReviewChatIds = useMemo(
    () =>
      new Set(
        worktreeChatSummaries
          .filter((summary) => summary.planReview != null)
          .map((summary) => summary.chatId),
      ),
    [worktreeChatSummaries],
  );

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

  if (
    pendingCreatedChat &&
    (pendingCreatedChat.worktreeKey !== worktreeKey ||
      chatPanelSummaries.some((c) => c.chatId === pendingCreatedChat.chatId))
  ) {
    setPendingCreatedChat(undefined);
  }

  const chatPanelsWithPending = useMemo(() => {
    if (filesOnly && !pairedChats) return [];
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
  }, [
    chatPanelSummaries,
    filesOnly,
    pairedChats,
    pendingCreatedChat,
    worktreeKey,
  ]);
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

  const chatProviderByChatId = useMemo(() => {
    const byId = new Map<string, string | undefined>();
    for (const summary of context.state.chatSummaries) {
      if (summary.scope !== 'worktree') continue;
      byId.set(summary.chatId, summary.providerType);
    }
    return byId;
  }, [context.state.chatSummaries]);

  const runningPairedChatIds = useRunningPairedChatIds();
  const streamingChatIds = useMemo(() => {
    const streaming = new Set<string>(runningPairedChatIds);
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
  }, [
    context.state.chatMessages,
    context.target.worktreeLocalId,
    runningPairedChatIds,
  ]);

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

  const contextRef = useRef(context);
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
      const chatId = crypto.randomUUID();
      const selectionId = isCloudLocalId(live.target.workspaceLocalId)
        ? `${CLOUD_ID_PREFIX}${chatId}`
        : chatId;
      const originatingTarget = live.target;
      const previousSelection = live.effectiveWorktreeChatId;

      setPendingCreatedChat({
        chatId: selectionId,
        title: 'New chat',
        worktreeKey,
      });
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
          if (result?.error !== undefined) {
            rollback(result.commandId);
            return;
          }
        })
        .catch(() => {
          rollback();
        });
    },
    [worktreeKey, noteWorktreeChatCreated],
  );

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
  const chatListLoading =
    selectWorktreeChatListStatus(
      context.state,
      context.target.workspaceLocalId,
      context.target.worktreeLocalId,
    ) === 'loading';
  const chatTabStatuses = useCallback(
    (chatId: string): string[] =>
      [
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
      renderPanelContent: (props): ReactNode => {
        if (!live) return renderRemoteControlPanelContent(props, context);
        if (props.kind === 'file-explorer')
          return renderRemoteControlPanelContent(props, {
            ...hostContext,
            effectiveWorktreeChatId: undefined,
          });
        const content =
          props.kind === 'activity-section'
            ? null
            : renderRemoteControlPanelContent(props, context);
        return (
          content ?? (
            <div className="p-3">
              <Notice>{FILES_ONLY_PANE_MESSAGE}</Notice>
            </div>
          )
        );
      },
      panelErrorHost,
      renderTabIcon,
      renderCollapsedTabIcon: renderTabIcon,
      renderTabLabel,
      getTabTitle,
      renderTabTooltip: renderTabTooltipService,
      renderTabTrailing,
      renderTabAccessibleStatus,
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
      hostContext,
      live,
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
        filesOnly || live,
      ),
    [context.terminalEnabled, context.providerQuotasEnabled, filesOnly, live],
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
        filesOnly={filesOnly}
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
  const unreadProps = unread ? { [PANEL_TAB_UNREAD_ATTRIBUTE]: true } : {};
  if (question && fill) {
    return (
      <PanelChatTabAttentionGlyph
        label="Question waiting"
        data-testid={`panel-tab-question-${chatId}`}
        {...unreadProps}
      />
    );
  }
  if (question) {
    return (
      <span className="inline-flex shrink-0 items-center" {...unreadProps}>
        <PanelChatTabQuestionMarker chatId={chatId} />
      </span>
    );
  }
  if (planReview) {
    return (
      <PanelChatTabAttentionGlyph
        label="Plan waiting for review"
        data-testid={`panel-tab-plan-review-${chatId}`}
        {...unreadProps}
      />
    );
  }
  if (backgroundTasks > 0 && !streaming) {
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
  if (tab.title && tab.title !== tab.kind) return tab.title;
  return titleForKind(tab.kind);
}
