/* eslint-disable react-refresh/only-export-components */
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import {
  PANEL_TAB_BUSY_ATTRIBUTE,
  PanelChatTabAttentionGlyph,
  PanelChatTabBackgroundGlyph,
  PanelChatTabQuestionMarker,
  PanelFillChatTabGlyph,
  PANEL_TAB_UNREAD_ATTRIBUTE,
  usePanelTabPosition,
  usePanelTabStyle,
} from '@canopy/ui-shared/components/panels';
import {
  ActivityPingDot,
  PanelActivityIndicator,
} from '@canopy/ui-shared/components';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib';
import { isPanelKind, isSessionBreakdownPanelInstance } from '@canopy/protocol';
import {
  ChatIcon,
  GlobeIcon,
  Lock,
  PlanModeIcon,
  Lock as AppCatalogLock,
} from '@canopy/ui-shared/icons/AppIcons';
import { AgentIcon } from '@canopy/ui-shared/icons';
import {
  resolveOverallDefault,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import {
  useChatStore,
  useChatTabStripTabById,
  type ChatTab,
  type ChatTabStripTab,
} from '@/stores/chatStore';
import {
  selectPipelinePanelTitle,
  usePipelinePanelUiStore,
} from '@/stores/pipelinePanelUiStore';
import { useDelegationActivityStore } from '@/stores/delegationActivityStore';
import {
  selectChatTabProviderBlocksClose,
  useLiveBackgroundTaskStore,
} from '@/stores/liveBackgroundTaskStore';
import { hasPendingQuestionForChat } from '@/stores/chat/pending-questions';
import { useDesktopFileTabDirty } from '@/lib/file-viewer/desktop-file-session-controller';
import { useBrowserLoading, useBrowserStore } from '@/stores/browserStore';
import { useTerminalActivityStore } from '@/stores/terminalActivityStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useWorktreeChatSelection } from '@/components/chat/useWorktreeChatSurfaceState';
import { ThinkingSpinner } from '@/components/shared/loading/spinners/ThinkingSpinner';
import { FileTypeIcon } from '@canopy/ui-shared/icons';
import { resolveChatTabProvider } from '@/lib/providerUi';
import { BotGlyph, ModelProviderIcon } from '@canopy/ui-shared/components';
import { useActivePrimaryPresentationBot } from '@/components/bots/useBotWorkspace';
import { usePanelWorktreeSelection } from '@/lib/panels/panel-worktree-context';
import {
  getActivitySectionIcon,
  getActivitySectionTitle,
  getPanelDefinition,
} from '@/lib/panels/registry';
import { currentEarlyAccessTitle } from '@/lib/earlyAccessTitles';
import { automationsPanelTabTitle } from '@/lib/panels/automations-variants';
import { chatTabStripLabel } from '@/lib/chatTabLabel';
import {
  earlierPrimaryLabel,
  earlierPrimaryProvider,
} from '@/lib/bots/bot-history';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BOT_CONVERSATIONS_COPY,
  useBotHeldTaskKeys,
} from '@canopy/ui-app/bots';
import { splitWorktreeKey } from '@/stores/chat/utils';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  getSidebarProjectEntries,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import {
  isLabsExperimentEnabled,
  useLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { useRemoteImagesAllowed } from '@/lib/remote-image';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

export function selectBrowserSnapshotById(
  worktrees: ReturnType<typeof useBrowserStore.getState>['worktrees'],
  browserId: string,
): BrowserSessionSnapshot | undefined {
  for (const bucket of Object.values(worktrees)) {
    const snapshot = bucket.browsers[browserId];
    if (snapshot !== undefined) {
      return snapshot;
    }
  }
  return undefined;
}

function browserDisplayLabel(
  snapshot: BrowserSessionSnapshot | undefined,
): string {
  const title = snapshot?.title.trim() ?? '';
  if (title.length > 0) {
    return title;
  }
  const url = snapshot?.url ?? '';
  if (url.length > 0 && url !== 'about:blank') {
    return url;
  }
  return getPanelDefinition('browser').title;
}

export function panelTabDisplayTitle(
  tab: PanelTabModel,
  terminalNames = useTerminalStore.getState().terminalCustomNames,
  heldKeys: ReadonlySet<string> = NO_HELD_KEYS,
): string {
  const bound = boundChatTabId(tab);
  if (bound !== null) {
    const chatTab = selectChatTabById(
      useChatStore.getState().worktreeChats,
      bound,
    );
    if (chatTab !== undefined) {
      const botsEnabled = isLabsExperimentEnabled(
        useLabsExperimentsStore.getState().snapshot,
        BOTS_EXPERIMENT_ID,
      );
      const earlier = botsEnabled
        ? earlierPrimaryProvider(useChatStore.getState().worktreeChats, bound)
        : null;
      const heldTitle =
        tab.kind === 'file-diff'
          ? undefined
          : heldTaskTabTitle(
              chatTab,
              heldScopeKey(
                useChatStore.getState().worktreeChats,
                bound,
                heldKeys,
              ),
              useStandaloneChatStore.getState(),
              useProjectsStore.getState().projects,
            );
      const live =
        tab.kind === 'file-diff'
          ? chatTab.title
          : (heldTitle ?? chatTabDisplayLabel(chatTab, earlier, botsEnabled));
      if (live !== undefined && live !== '') {
        return live;
      }
    }
  }
  const terminalName = terminalCustomName(tab, terminalNames);
  if (terminalName !== undefined) return terminalName;
  if (tab.kind === 'browser') {
    const browserId = tab.instance?.browserId;
    if (browserId !== undefined && browserId.length > 0) {
      return browserDisplayLabel(
        selectBrowserSnapshotById(
          useBrowserStore.getState().worktrees,
          browserId,
        ),
      );
    }
    return getPanelDefinition('browser').title;
  }
  if (tab.kind === 'pipeline-execution') {
    const runTitle = boundPipelineRunTitle(tab);
    if (runTitle !== undefined) return runTitle;
  }
  if (tab.kind === 'session-breakdown') {
    return getPanelDefinition('session-breakdown').title;
  }
  if (tab.kind === 'mod-pane') {
    return getPanelDefinition('mod-pane').title;
  }
  if (tab.kind === 'automations') {
    const label = automationsPanelTabTitle(tab.title, tab.instance?.variant);
    if (label !== undefined) return label;
  }
  if (tab.kind === 'subagent-chat') {
    const title = tab.title.trim();
    return title.length > 0 && title !== tab.kind
      ? title
      : getPanelDefinition('subagent-chat').title;
  }
  if (isPanelKind(tab.kind) && (tab.title === '' || tab.title === tab.kind)) {
    return currentEarlyAccessTitle(getPanelDefinition(tab.kind).title);
  }
  const fallback = defaultTabTitle(tab);
  return fallback !== undefined &&
    currentEarlyAccessTitle(tab.title) === currentEarlyAccessTitle(fallback)
    ? currentEarlyAccessTitle(fallback)
    : tab.title;
}

function defaultTabTitle(tab: PanelTabModel): string | undefined {
  if (tab.kind === 'activity-card') {
    const sectionId = tab.instance?.sectionId;
    return sectionId !== undefined
      ? getActivitySectionTitle(sectionId)
      : undefined;
  }
  return isPanelKind(tab.kind) ? getPanelDefinition(tab.kind).title : undefined;
}

function boundPipelineRunTitle(tab: PanelTabModel): string | undefined {
  const executionId = tab.instance?.executionId;
  if (executionId === undefined || executionId.length === 0) return undefined;
  return selectPipelinePanelTitle(
    usePipelinePanelUiStore.getState(),
    tab.panelId,
    executionId,
  );
}

function boundChatTabId(tab: PanelTabModel): string | null {
  if (tab.kind === 'chat') {
    return tab.instance?.chatTabId ?? null;
  }
  if (tab.kind === 'file-diff') {
    return tab.instance?.fileTabId ?? null;
  }
  return null;
}

function sessionBreakdownChatId(tab: PanelTabModel): string | null {
  return tab.kind === 'session-breakdown' &&
    isSessionBreakdownPanelInstance(tab.instance)
    ? tab.instance.chatId
    : null;
}

function selectChatTabById(
  worktreeChats: ReturnType<typeof useChatStore.getState>['worktreeChats'],
  tabId: string,
): ChatTab | undefined {
  for (const wc of Object.values(worktreeChats)) {
    const tab = wc.tabs.find((candidate) => candidate.id === tabId);
    if (tab) {
      return tab;
    }
  }
  return undefined;
}

function useBoundChatTab(tabId: string): ChatTabStripTab | undefined {
  return useChatTabStripTabById(tabId);
}

function useBoundChatBackgroundWork(tabId: string): {
  tasks: number;
  blocksClose: boolean;
} {
  const delegations = useDelegationActivityStore((state) =>
    Object.values(state.byChat).reduce(
      (total, entry) =>
        entry.chatId === tabId ? total + entry.live + entry.queued : total,
      0,
    ),
  );
  const liveTasks = useLiveBackgroundTaskStore((state) =>
    Object.values(state.byChat).reduce(
      (total, entry) =>
        entry.chatId === tabId ? total + entry.liveTasks.length : total,
      0,
    ),
  );
  const blockingTasks = useLiveBackgroundTaskStore((state) =>
    selectChatTabProviderBlocksClose(state, tabId),
  );
  return {
    tasks: delegations + liveTasks,
    blocksClose: delegations > 0 || blockingTasks,
  };
}

function useAwaitingApproval(tab: ChatTabStripTab | undefined): boolean {
  const pendingForChat = useChatStore((s) =>
    tab !== undefined
      ? Object.values(s.pendingPlanExits).some((pe) => pe.chatId === tab.id)
      : false,
  );
  return tab !== undefined && (!!tab.pendingPlanExit || pendingForChat);
}

function useAwaitingToolApproval(tab: ChatTabStripTab | undefined): boolean {
  return useChatStore((s) =>
    tab !== undefined
      ? Object.values(s.pendingApprovals).some(
          (approval) => approval.chatId === tab.id,
        )
      : false,
  );
}

function useAwaitingQuestion(chatTabId: string): boolean {
  const selection = usePanelActivityWorktreeSelection();
  return useChatStore((s) =>
    selection !== null
      ? hasPendingQuestionForChat(
          s.pendingQuestions,
          selection.projectId,
          selection.worktreeId,
          chatTabId,
        )
      : false,
  );
}

function showsBackgroundGlyph(state: {
  backgroundTasks: number;
  streaming: boolean;
  awaitingUser: boolean;
}): boolean {
  return state.backgroundTasks > 0 && !state.streaming && !state.awaitingUser;
}

function useFillLeadingGlyphStatus(chatTabId: string): string | null {
  const tab = useBoundChatTab(chatTabId);
  const awaitingApproval = useAwaitingApproval(tab);
  const awaitingToolApproval = useAwaitingToolApproval(tab);
  const awaitingQuestion = useAwaitingQuestion(chatTabId);
  const fillTabs = usePanelTabStyle() === 'fill';
  if (!fillTabs || tab === undefined) return null;
  const awaitingUser =
    awaitingQuestion || awaitingToolApproval || awaitingApproval;
  const states = [
    tab.status === 'streaming' && !awaitingUser ? 'running' : null,
    awaitingQuestion ? 'question waiting' : null,
    !awaitingQuestion && awaitingToolApproval ? 'approval needed' : null,
    !awaitingQuestion && !awaitingToolApproval && awaitingApproval
      ? 'plan waiting for review'
      : null,
    tab.unread === true ? 'unread' : null,
  ].filter((state) => state !== null);
  return states.length > 0 ? states.join(', ') : null;
}

function useDefaultWorktreeModel(): ChatModel | undefined {
  return useChatStore((s) =>
    s.modelDefaults
      ? resolveOverallDefault(
          s.modelDefaults.worktreeModelByProvider,
          s.modelDefaults.worktreeProvider,
        ).model
      : undefined,
  );
}

function ChatPanelTabLeadingContent({
  chatTabId,
}: {
  chatTabId: string;
}): JSX.Element {
  const tab = useBoundChatTab(chatTabId);
  const background = useBoundChatBackgroundWork(chatTabId);
  const awaitingApproval = useAwaitingApproval(tab);
  const awaitingToolApproval = useAwaitingToolApproval(tab);
  const awaitingQuestion = useAwaitingQuestion(chatTabId);
  const defaultWorktreeModel = useDefaultWorktreeModel();
  const primaryBot = useActivePrimaryPresentationBot();
  const primaryIdentity =
    primaryBot !== null && tab !== undefined && tab.role === 'primary'
      ? primaryBot
      : null;
  const fillTabs = usePanelTabStyle() === 'fill';
  const tabPosition = usePanelTabPosition();
  const unread = tab?.unread === true;
  const unreadProps = unread
    ? {
        'aria-label': 'Unread chat tab',
        'data-testid': `panel-tab-unread-${chatTabId}`,
        [PANEL_TAB_UNREAD_ATTRIBUTE]: true,
        title: 'Unread chat tab',
      }
    : {};

  if (tab === undefined) {
    return (
      <span className="inline-flex shrink-0 items-center" {...unreadProps}>
        {getPanelDefinition('chat').icon}
      </span>
    );
  }
  if (
    fillTabs &&
    (awaitingQuestion || awaitingToolApproval || awaitingApproval)
  ) {
    const label = awaitingQuestion
      ? 'Question waiting'
      : awaitingToolApproval
        ? 'Approval needed'
        : 'Plan waiting for review';
    return (
      <PanelChatTabAttentionGlyph
        label={label}
        data-testid={
          awaitingQuestion
            ? `panel-tab-question-${chatTabId}`
            : awaitingToolApproval
              ? `panel-tab-tool-approval-${chatTabId}`
              : `panel-tab-plan-review-${chatTabId}`
        }
        {...unreadProps}
      />
    );
  }
  if (awaitingQuestion) {
    return (
      <span className="inline-flex shrink-0 items-center" {...unreadProps}>
        <PanelChatTabQuestionMarker chatId={chatTabId} />
      </span>
    );
  }
  if (
    showsBackgroundGlyph({
      backgroundTasks: background.tasks,
      streaming: tab.status === 'streaming',
      awaitingUser:
        awaitingApproval || awaitingToolApproval || awaitingQuestion,
    })
  ) {
    return (
      <PanelChatTabBackgroundGlyph
        backgroundTasks={background.tasks}
        fill={fillTabs}
        unread={unread}
        blocksClose={background.blocksClose}
        {...unreadProps}
      />
    );
  }
  if (
    tab.status === 'streaming' &&
    !awaitingApproval &&
    !awaitingToolApproval &&
    !awaitingQuestion
  ) {
    if (fillTabs)
      return <PanelFillChatTabGlyph busy unread={unread} {...unreadProps} />;
    return (
      <span
        className="inline-flex shrink-0 items-center"
        {...{ [PANEL_TAB_BUSY_ATTRIBUTE]: 'true' }}
        {...unreadProps}
      >
        <ThinkingSpinner
          sizePx={12}
          tone={unread ? 'unread' : 'active'}
          className="shrink-0"
        />
      </span>
    );
  }
  if (awaitingApproval) {
    return (
      <span className="inline-flex shrink-0 items-center" {...unreadProps}>
        <PlanModeIcon
          size="sm"
          className={`shrink-0 ${OPERATIONAL_STATUS_COLORS.unread.foreground}`}
        />
      </span>
    );
  }
  if (awaitingToolApproval) {
    return (
      <span
        className="inline-flex shrink-0 items-center justify-center"
        aria-label="Approval needed"
        title="Approval needed"
        data-testid={`panel-tab-tool-approval-${chatTabId}`}
        {...unreadProps}
      >
        <Dot tone="attention" />
      </span>
    );
  }
  if (fillTabs && unread) {
    return <PanelFillChatTabGlyph busy={false} unread {...unreadProps} />;
  }
  if (primaryIdentity !== null) {
    return (
      <span
        className="inline-flex shrink-0 items-center"
        data-testid={`panel-tab-bot-primary-${chatTabId}`}
        {...unreadProps}
      >
        <BotGlyph
          value={primaryIdentity.glyph}
          botId={primaryIdentity.botId}
          size="xs"
        />
      </span>
    );
  }
  if (fillTabs && tabPosition !== null) {
    return <PanelFillChatTabGlyph busy={false} {...unreadProps} />;
  }
  const provider = resolveChatTabProvider(tab, defaultWorktreeModel);
  const glyphClassName = fillTabs
    ? 'shrink-0'
    : `shrink-0 ${unread ? OPERATIONAL_STATUS_COLORS.unread.foreground : 'fg-secondary'}`;
  return (
    <span className="inline-flex shrink-0 items-center" {...unreadProps}>
      {provider !== undefined ? (
        <ModelProviderIcon
          provider={provider}
          size="xs"
          tone={fillTabs ? 'inherit' : unread ? 'unread' : 'secondary'}
          className="shrink-0"
        />
      ) : (
        <ChatIcon size="sm" className={glyphClassName} />
      )}
    </span>
  );
}

function FilePanelTabFileType({
  fileTabId,
  fallbackTitle,
}: {
  fileTabId: string;
  fallbackTitle: string;
}): JSX.Element {
  const tab = useBoundChatTab(fileTabId);
  return (
    <FileTypeIcon
      filename={tab?.title ?? fallbackTitle}
      size="sm"
      className="shrink-0"
    />
  );
}

export function boundBrowserId(tab: PanelTabModel): string | null {
  if (tab.kind !== 'browser') {
    return null;
  }
  const browserId = tab.instance?.browserId;
  return browserId !== undefined && browserId.length > 0 ? browserId : null;
}

export function useBrowserLabel(browserId: string): string {
  return useBrowserStore((s) =>
    browserDisplayLabel(selectBrowserSnapshotById(s.worktrees, browserId)),
  );
}

export function isPanelTabTitlePrivate(
  tab: PanelTabModel,
  terminalNames = useTerminalStore.getState().terminalCustomNames,
): boolean {
  if (
    tab.kind === 'plan' ||
    tab.kind === 'plan-diagram' ||
    tab.kind === 'chat' ||
    tab.kind === 'subagent-chat'
  )
    return true;
  return terminalCustomName(tab, terminalNames) !== undefined;
}

export function usePanelTabTitleResolvers(): {
  getTabTitle: (tab: PanelTabModel) => string;
  isTabTitlePrivate: (tab: PanelTabModel) => boolean;
} {
  const terminalNames = useTerminalStore((state) => state.terminalCustomNames);
  const heldKeys = useBotHeldTaskKeys();
  return useMemo(
    () => ({
      getTabTitle: (tab) => panelTabDisplayTitle(tab, terminalNames, heldKeys),
      isTabTitlePrivate: (tab) => isPanelTabTitlePrivate(tab, terminalNames),
    }),
    [terminalNames, heldKeys],
  );
}

function terminalCustomName(
  tab: PanelTabModel,
  names: Readonly<Record<string, string>>,
): string | undefined {
  const terminalId =
    tab.kind === 'terminal' ? tab.instance?.terminalId : undefined;
  return terminalId ? names[terminalId] : undefined;
}

function TerminalPanelTabLabel({ tab }: { tab: PanelTabModel }): JSX.Element {
  const name = useTerminalStore((state) =>
    terminalCustomName(tab, state.terminalCustomNames),
  );
  return name === undefined ? (
    <>{panelTabDisplayTitle(tab)}</>
  ) : (
    <span className={POSTHOG_REPLAY_MASK_CLASS}>{name}</span>
  );
}

function BrowserPanelTabLabel({
  browserId,
}: {
  browserId: string;
}): JSX.Element {
  return <>{useBrowserLabel(browserId)}</>;
}

export function BrowserPanelTabFavicon({
  browserId,
}: {
  browserId: string;
}): JSX.Element {
  const faviconUrl = useBrowserStore((s) => {
    const url = selectBrowserSnapshotById(s.worktrees, browserId)?.faviconUrl;
    return url !== undefined && url.length > 0 ? url : undefined;
  });
  const [failedFaviconUrl, setFailedFaviconUrl] = useState<string | null>(null);
  const remoteImages = useRemoteImagesAllowed();
  useEffect(() => {
    setFailedFaviconUrl(null);
  }, [faviconUrl]);

  if (
    !remoteImages ||
    faviconUrl === undefined ||
    failedFaviconUrl === faviconUrl
  ) {
    return (
      <GlobeIcon
        size="sm"
        className="shrink-0"
        data-testid={`panel-tab-browser-globe-${browserId}`}
      />
    );
  }
  return (
    <img
      src={faviconUrl}
      alt=""
      aria-hidden="true"
      width={14}
      height={14}
      className="shrink-0 object-contain"
      draggable={false}
      data-testid={`panel-tab-browser-favicon-${browserId}`}
      onError={(): void => {
        setFailedFaviconUrl(faviconUrl);
      }}
    />
  );
}

function BrowserPanelTabTooltip({
  browserId,
}: {
  browserId: string;
}): JSX.Element {
  const label = useBrowserLabel(browserId);
  return (
    <span
      className="canopy-panel-tab-rich-tooltip"
      data-testid={`panel-tab-browser-tooltip-${browserId}`}
    >
      <span className="canopy-panel-tab-rich-tooltip-subtitle">
        <GlobeIcon size="sm" aria-hidden="true" />
        Browser
      </span>
      <span
        className="canopy-panel-tab-rich-tooltip-separator"
        aria-hidden="true"
      >
        {' · '}
      </span>
      <span className="canopy-panel-tab-rich-tooltip-title">{label}</span>
    </span>
  );
}

export function renderPanelTabIcon(tab: PanelTabModel): ReactNode {
  const bound = boundChatTabId(tab);
  if (bound !== null && tab.kind === 'chat') {
    return <ChatPanelTabLeadingContent chatTabId={bound} />;
  }
  if (bound !== null && tab.kind === 'file-diff') {
    return <FilePanelTabFileType fileTabId={bound} fallbackTitle={tab.title} />;
  }
  const browserId = boundBrowserId(tab);
  if (browserId !== null) {
    return <BrowserPanelTabFavicon browserId={browserId} />;
  }
  if (tab.kind === 'activity-card') {
    const sectionId = tab.instance?.sectionId;
    const sectionIcon =
      sectionId !== undefined ? getActivitySectionIcon(sectionId) : undefined;
    return sectionIcon ?? getPanelDefinition('activity-card').icon;
  }
  if (tab.kind === 'subagents' || tab.kind === 'subagent-chat') {
    return <AgentIcon />;
  }
  return isPanelKind(tab.kind) ? getPanelDefinition(tab.kind).icon : undefined;
}

export function renderPanelTabTooltip(tab: PanelTabModel): ReactNode | null {
  if (tab.kind === 'session-breakdown' || tab.kind === 'mod-pane') {
    return getPanelDefinition(tab.kind).title;
  }
  const browserId = boundBrowserId(tab);
  if (browserId !== null) {
    return <BrowserPanelTabTooltip browserId={browserId} />;
  }
  return null;
}

const NO_HELD_KEYS: ReadonlySet<string> = new Set();

function heldScopeKey(
  worktreeChats: ReturnType<typeof useChatStore.getState>['worktreeChats'],
  tabId: string,
  heldKeys: ReadonlySet<string>,
): string | null {
  if (heldKeys.size === 0) return null;
  for (const [key, chats] of Object.entries(worktreeChats))
    if (chats.tabs.some((candidate) => candidate.id === tabId))
      return heldKeys.has(key) ? key : null;
  return null;
}

function heldTaskTabTitle(
  tab: { readonly customTitle?: string; readonly description?: string },
  scopeKey: string | null,
  standalone: ReturnType<typeof useStandaloneChatStore.getState>,
  projects: ReturnType<typeof useProjectsStore.getState>['projects'],
): string | undefined {
  if (scopeKey === null || tab.customTitle?.trim() || tab.description?.trim())
    return undefined;
  const { projectId, worktreeId } = splitWorktreeKey(scopeKey);
  const entryTitle = getSidebarProjectEntries(standalone, projectId).find(
    (entry) => entry.id === worktreeId,
  )?.title;
  const project = projects.find((candidate) => candidate.id === projectId);
  const worktreeName =
    project !== undefined && 'worktrees' in project
      ? project.worktrees.find((worktree) => worktree.uuid === worktreeId)
          ?.displayName
      : undefined;
  return (entryTitle ?? worktreeName)?.trim() || undefined;
}

function useHeldTaskTabTitle(
  tab:
    | { readonly customTitle?: string; readonly description?: string }
    | undefined,
  tabId: string,
): string | undefined {
  const heldKeys = useBotHeldTaskKeys();
  const scopeKey = useChatStore((state) =>
    heldScopeKey(state.worktreeChats, tabId, heldKeys),
  );
  const projects = useProjectsStore((state) =>
    scopeKey === null ? null : state.projects,
  );
  return useStandaloneChatStore((state) =>
    tab === undefined || projects === null
      ? undefined
      : heldTaskTabTitle(tab, scopeKey, state, projects),
  );
}

function chatTabDisplayLabel(
  tab: Parameters<typeof chatTabStripLabel>[0] & {
    readonly role?: 'primary';
  },
  earlierPrimary: AgentProviderType | null,
  botsEnabled: boolean,
): string {
  if (botsEnabled && tab.role === 'primary')
    return BOT_CONVERSATIONS_COPY.primaryChat;
  return earlierPrimary !== null && !tab.customTitle?.trim()
    ? earlierPrimaryLabel(earlierPrimary)
    : chatTabStripLabel(tab);
}

export function chatTabLabelFor(
  worktreeChats: Parameters<typeof earlierPrimaryProvider>[0],
  tab: Parameters<typeof chatTabDisplayLabel>[0] & { readonly id: string },
): string {
  return chatTabDisplayLabel(
    tab,
    earlierPrimaryProvider(worktreeChats, tab.id),
    true,
  );
}

function useEarlierPrimaryProvider(tabId: string): AgentProviderType | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  return useChatStore((state) =>
    botsEnabled ? earlierPrimaryProvider(state.worktreeChats, tabId) : null,
  );
}

function BoundChatTabLabel({
  tabId,
  isFileTab,
  fallbackTitle,
}: {
  tabId: string;
  isFileTab: boolean;
  fallbackTitle: string;
}): JSX.Element {
  const tab = useBoundChatTab(tabId);
  const heldTitle = useHeldTaskTabTitle(tab, tabId);
  const earlierPrimary = useEarlierPrimaryProvider(tabId);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const glyphStatus = useFillLeadingGlyphStatus(tabId);
  const primaryRole =
    botsEnabled && !isFileTab && tab !== undefined && tab.role === 'primary';
  const label =
    tab === undefined
      ? fallbackTitle
      : isFileTab
        ? tab.title
        : (heldTitle ?? chatTabDisplayLabel(tab, earlierPrimary, botsEnabled));
  return isFileTab ? (
    <>{label}</>
  ) : (
    <>
      <span
        className={
          primaryRole && heldTitle === undefined
            ? undefined
            : POSTHOG_REPLAY_MASK_CLASS
        }
      >
        {label}
      </span>
      {glyphStatus !== null ? (
        <span className="sr-only">, {glyphStatus}</span>
      ) : null}
    </>
  );
}

export function renderPanelTabLabel(tab: PanelTabModel): ReactNode {
  const bound = boundChatTabId(tab);
  if (bound !== null) {
    return (
      <BoundChatTabLabel
        tabId={bound}
        isFileTab={tab.kind === 'file-diff'}
        fallbackTitle={panelTabDisplayTitle(tab)}
      />
    );
  }
  const breakdownChatId = sessionBreakdownChatId(tab);
  if (breakdownChatId !== null) {
    return (
      <BoundSessionBreakdownTabLabel
        chatId={breakdownChatId}
        fallbackTitle={sessionBreakdownStoredTitle(tab)}
      />
    );
  }
  if (tab.kind === 'terminal' && tab.instance?.terminalId) {
    return <TerminalPanelTabLabel tab={tab} />;
  }
  const browserId = boundBrowserId(tab);
  if (browserId !== null) {
    return <BrowserPanelTabLabel browserId={browserId} />;
  }
  if (tab.kind === 'mod-pane') {
    const storedTitle = tab.title.trim();
    return (
      <span className={POSTHOG_REPLAY_MASK_CLASS}>
        {storedTitle.length > 0 && storedTitle !== tab.kind
          ? storedTitle
          : getPanelDefinition('mod-pane').title}
      </span>
    );
  }
  if (tab.kind === 'activity-card') {
    const sectionId = tab.instance?.sectionId;
    return sectionId !== undefined
      ? currentEarlyAccessTitle(getActivitySectionTitle(sectionId))
      : panelTabDisplayTitle(tab);
  }
  const executionId = tab.instance?.executionId;
  if (
    tab.kind === 'pipeline-execution' &&
    executionId !== undefined &&
    executionId.length > 0
  ) {
    return (
      <PipelineRunTabLabel
        panelId={tab.panelId}
        executionId={executionId}
        fallbackTitle={panelTabDisplayTitle(tab)}
      />
    );
  }
  if (
    tab.kind === 'plan' ||
    tab.kind === 'plan-diagram' ||
    tab.kind === 'subagent-chat'
  ) {
    return (
      <span className={POSTHOG_REPLAY_MASK_CLASS}>
        {panelTabDisplayTitle(tab)}
      </span>
    );
  }
  return panelTabDisplayTitle(tab);
}

function sessionBreakdownStoredTitle(tab: PanelTabModel): string {
  const storedTitle = tab.title.trim();
  return storedTitle.length > 0 && storedTitle !== tab.kind
    ? tab.title
    : getPanelDefinition('session-breakdown').title;
}

function BoundSessionBreakdownTabLabel({
  chatId,
  fallbackTitle,
}: {
  chatId: string;
  fallbackTitle: string;
}): JSX.Element {
  const chatTab = useBoundChatTab(chatId);
  const description = chatTab?.description?.trim() ?? '';
  const title =
    chatTab === undefined
      ? fallbackTitle
      : description.length > 0
        ? description
        : chatTab.title;
  return <span className={POSTHOG_REPLAY_MASK_CLASS}>{title}</span>;
}

function PipelineRunTabLabel({
  panelId,
  executionId,
  fallbackTitle,
}: {
  panelId: string;
  executionId: string;
  fallbackTitle: string;
}): JSX.Element {
  const title = usePipelinePanelUiStore((state) =>
    selectPipelinePanelTitle(state, panelId, executionId),
  );
  return <>{title ?? fallbackTitle}</>;
}

function ClassicReadOnlyLockGlyph(): JSX.Element {
  return (
    <AppCatalogLock
      width="11"
      height="11"
      className="shrink-0 fg-secondary"
      aria-hidden="true"
    />
  );
}

function ReadOnlyLockGlyph(): JSX.Element {
  return (
    <span aria-label="Read-only" title="Read-only" className="inline-flex">
      <Lock width={14} height={14} className="shrink-0" />
    </span>
  );
}

function ChatPanelTabTrailing({
  chatTabId,
}: {
  chatTabId: string;
}): JSX.Element | null {
  return usePanelTabStyle() === 'fill' ? (
    <FillChatPanelTabTrailing chatTabId={chatTabId} />
  ) : (
    <ClassicChatPanelTabTrailing chatTabId={chatTabId} />
  );
}

function ClassicChatPanelTabTrailing({
  chatTabId,
}: {
  chatTabId: string;
}): JSX.Element | null {
  const tab = useBoundChatTab(chatTabId);
  const awaitingQuestion = useAwaitingQuestion(chatTabId);
  if (tab === undefined) {
    return null;
  }
  return (
    <>
      {awaitingQuestion ? (
        <span
          className="sr-only"
          data-testid={`panel-tab-question-label-${chatTabId}`}
        >
          Question waiting
        </span>
      ) : null}
      {tab.readOnly === true ? <ClassicReadOnlyLockGlyph /> : null}
    </>
  );
}

function FillChatPanelTabTrailing({
  chatTabId,
}: {
  chatTabId: string;
}): JSX.Element | null {
  const tab = useBoundChatTab(chatTabId);
  return tab?.readOnly === true ? <ReadOnlyLockGlyph /> : null;
}

function FilePanelTabTrailing({
  fileTabId,
}: {
  fileTabId: string;
}): JSX.Element | null {
  const isDirty = useDesktopFileTabDirty(fileTabId);
  const fillTabs = usePanelTabStyle() === 'fill';
  if (!isDirty) {
    return null;
  }
  return (
    <span
      title="Unsaved changes"
      className={`${fillTabs ? '' : 'ml-0.5 '}inline-flex shrink-0`}
    >
      <Dot
        tone="attention"
        label="Unsaved changes"
        data-testid={`panel-tab-dirty-${fileTabId}`}
      />
    </span>
  );
}

function usePanelActivityWorktreeSelection(): WorktreeSelection | null {
  const panelSelection = usePanelWorktreeSelection();
  const globalSelection = useWorktreeChatSelection();
  return panelSelection !== undefined ? panelSelection : globalSelection;
}

function useTerminalActivityRunning(
  selection: WorktreeSelection | null,
  terminalId?: string,
): boolean {
  return useTerminalActivityStore((state) => {
    if (!selection) return false;
    const worktreeKey = `${selection.projectId}/${selection.worktreeId}`;
    if (terminalId) {
      return (
        state.entriesByWorktree[worktreeKey]?.[terminalId]?.running ?? false
      );
    }
    return state.runningWorktreeKeys.has(worktreeKey);
  });
}

function TerminalPanelTabTrailing({
  terminalId,
}: {
  terminalId?: string;
}): JSX.Element | null {
  const selection = usePanelActivityWorktreeSelection();
  const running = useTerminalActivityRunning(selection, terminalId);
  return running ? (
    <ActivityPingDot
      label="Running"
      testId={
        terminalId
          ? `panel-tab-terminal-running-${terminalId}`
          : 'panel-tab-terminal-running'
      }
    />
  ) : null;
}

function BrowserPanelTabTrailing({
  browserId,
}: {
  browserId: string;
}): JSX.Element | null {
  const loading = useBrowserLoading(browserId);
  return loading ? (
    <ActivityPingDot
      label="Loading"
      testId={`panel-tab-browser-loading-${browserId}`}
    />
  ) : null;
}

export function renderPanelTabTrailing(tab: PanelTabModel): ReactNode {
  if (tab.kind === 'terminal') {
    return <TerminalPanelTabTrailing terminalId={tab.instance?.terminalId} />;
  }
  const trailingBrowserId = boundBrowserId(tab);
  if (trailingBrowserId !== null) {
    return <BrowserPanelTabTrailing browserId={trailingBrowserId} />;
  }
  const bound = boundChatTabId(tab);
  if (bound === null) {
    return null;
  }
  return tab.kind === 'chat' ? (
    <ChatPanelTabTrailing chatTabId={bound} />
  ) : (
    <FilePanelTabTrailing fileTabId={bound} />
  );
}

function TerminalCollapsedTabActivity({
  terminalId,
}: {
  terminalId?: string;
}): JSX.Element {
  const selection = usePanelActivityWorktreeSelection();
  const running = useTerminalActivityRunning(selection, terminalId);
  return (
    <PanelActivityIndicator
      active={running}
      label="Running"
      testId={
        terminalId
          ? `panel-collapsed-terminal-active-${terminalId}`
          : 'panel-collapsed-terminal-active'
      }
    >
      {getPanelDefinition('terminal').icon}
    </PanelActivityIndicator>
  );
}

function BrowserCollapsedTabActivity({
  browserId,
}: {
  browserId: string;
}): JSX.Element {
  const loading = useBrowserLoading(browserId);
  return (
    <PanelActivityIndicator
      active={loading}
      label="Loading"
      testId={`panel-collapsed-browser-active-${browserId}`}
    >
      <BrowserPanelTabFavicon browserId={browserId} />
    </PanelActivityIndicator>
  );
}

export function renderPanelCollapsedTabIcon(tab: PanelTabModel): ReactNode {
  if (tab.kind === 'terminal') {
    return (
      <TerminalCollapsedTabActivity terminalId={tab.instance?.terminalId} />
    );
  }
  const browserId = boundBrowserId(tab);
  if (browserId !== null) {
    return <BrowserCollapsedTabActivity browserId={browserId} />;
  }
  return renderPanelTabIcon(tab);
}

export function renderPanelTabAccessibleStatus(tab: PanelTabModel): ReactNode {
  const chatId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
  return chatId ? <ChatPanelTabQuestionDescription chatTabId={chatId} /> : null;
}

function ChatPanelTabQuestionDescription({
  chatTabId,
}: {
  chatTabId: string;
}): ReactNode {
  const awaitingQuestion = useAwaitingQuestion(chatTabId);
  const glyphStatus = useFillLeadingGlyphStatus(chatTabId);
  if (glyphStatus !== null) {
    return glyphStatus.charAt(0).toUpperCase() + glyphStatus.slice(1);
  }
  return awaitingQuestion ? 'Question waiting' : null;
}

export { BrowserPanelTabFavicon as BrowserPanelTabIcon };
