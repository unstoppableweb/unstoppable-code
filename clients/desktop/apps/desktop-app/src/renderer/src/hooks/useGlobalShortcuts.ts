import { useEffect } from 'react';
import {
  currentPipelineAssistantTarget,
  pipelineAssistantChatKey,
} from '@/components/pipeline/pipelineAssistantScope';
import type { NavigationPage } from '@/stores/navigationStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useNavigationHistoryStore } from '@/stores/navigationHistoryStore';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatStore } from '@/stores/chatStore';
import { isMainContentCoveredByLiveShare } from '@/stores/mainContentCover';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useBrowserStore } from '@/stores/browserStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { openCurrentWorktreePr } from '@/components/pr-picker/openCurrentPr';
import { isCoworkChatTarget } from '@/lib/cowork';
import { shownTaskBlocksCommand } from '@/lib/panels/paired-computer-support';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import { getActivePanel } from '@/lib/newTabShortcut';
import {
  isAltCodeShortcutEvent,
  isDictationShortcutEvent,
  isBrowserSurfaceTarget,
  isBehindModal,
  isBrowserHistoryShortcutEvent,
  isDialogTarget,
  isEditableTarget,
  isHistoryChordClaimed,
  isShortcutEvent,
  isTerminalTarget,
  type CommandId,
  type ShortcutEventLike,
} from '@/lib/keyboardShortcuts';
import { runNewTabShortcut } from '@/lib/newTabShortcut';
import { createChatFromPress } from '@/stores/chat/paired-create-chat';
import { runCloseTabShortcut } from '@/lib/closeTabShortcut';
import { requestBrowserUrlFocus } from '@/lib/browserUrlFocus';
import { requestTerminalSpawn } from '@/lib/terminalSpawnRequests';
import { ensureTerminalPanelVisible } from '@/lib/panels/terminal-panel-activation';
import {
  findEditableSafePanelShortcut,
  matchesPanelShortcutBinding,
  PANEL_SHORTCUT_BINDINGS,
  runPanelCommand,
} from '@/lib/panels/commands';
import {
  getActivePanelId,
  getPanelLayoutViewModel,
  makeWorktreePanelKey,
} from '@/stores/panelLayoutStore';
import {
  resolveFallbackFindTarget,
  runFindShortcut,
  type FindTarget,
} from '@/lib/find/findShortcut';
import {
  OPEN_CHAT_ATTACHMENTS_EVENT,
  type ChatAttachmentShortcutTarget,
} from '@/lib/chatAttachmentShortcut';
import {
  requestEffortLevelCycle,
  requestDictationPress,
  requestDictationRelease,
  requestModelPickerOpen,
  requestWorkspacePickerOpen,
  type ComposerShortcutScope,
} from '@/lib/composerShortcutRequests';

export { OPEN_CHAT_ATTACHMENTS_EVENT } from '@/lib/chatAttachmentShortcut';

interface PageShortcut {
  key: string;
  page: NavigationPage;
}

const PAGE_SHORTCUTS: PageShortcut[] = [
  { key: '2', page: 'main' },
  { key: '3', page: 'chat' },
  { key: '4', page: 'workflows-library' },
  { key: '5', page: 'plugins' },
  { key: '6', page: 'audit' },
  { key: '7', page: 'usage' },
  { key: '8', page: 'workflows' },
  { key: '9', page: 'statistics' },
];

function blockedForShownTask(command: CommandId): boolean {
  return shownTaskBlocksCommand(command, useChatStore.getState());
}

function getNormalSelectedWorktree(): {
  projectId: string;
  worktreeId: string;
} | null {
  const selection = activeChatSelection(useChatStore.getState());
  if (!selection || isCoworkChatTarget(selection.projectId)) {
    return null;
  }

  return selection;
}

function getVisibleGridSelection(): {
  projectId: string;
  worktreeId: string;
} | null {
  const selection = activeChatSelection(useChatStore.getState());
  if (!selection) {
    return null;
  }
  const activePage = useNavigationStore.getState().activePage;
  const isCowork = isCoworkChatTarget(selection.projectId);
  if (activePage === 'main' && !isCowork) {
    return selection;
  }
  if (activePage === 'chat' && isCowork) {
    return selection;
  }
  return null;
}

function getActiveBrowserId(): string | null {
  const selection = getVisibleGridSelection();
  if (!selection) {
    return null;
  }
  const bucket =
    useBrowserStore.getState().worktrees[
      `${selection.projectId}/${selection.worktreeId}`
    ];
  return bucket?.activeBrowserId ?? null;
}

function resolveMainWindowFindFallback(): FindTarget | null {
  const selection = getVisibleGridSelection();
  const activeGroupId = selection
    ? (getPanelLayoutViewModel(
        makeWorktreePanelKey(selection.projectId, selection.worktreeId),
      )?.activeGroupId ?? null)
    : null;
  return resolveFallbackFindTarget(document, activeGroupId);
}

function handleNewTabChord(target: EventTarget | null): void {
  const navigation = useNavigationStore.getState();
  const selection = useChatStore.getState().selectedWorktree;
  const isCowork =
    selection !== null && isCoworkChatTarget(selection.projectId);

  if (navigation.activePage === 'chat' && selection && isCowork) {
    runNewTabShortcut({
      projectId: selection.projectId,
      worktreeId: selection.worktreeId,
      target,
      createChatTab: (): void => {
        void useStandaloneChatStore.getState().startNewChat();
      },
    });
    return;
  }

  const normal = getNormalSelectedWorktree();
  if (
    navigation.activePage === 'main' &&
    normal &&
    !blockedForShownTask('new-chat-tab')
  ) {
    runNewTabShortcut({
      projectId: normal.projectId,
      worktreeId: normal.worktreeId,
      target,
      createChatTab: (): void => {
        createChatFromPress(normal);
      },
    });
    return;
  }

  if (
    navigation.activePage === 'workflows-library' &&
    navigation.workflowEdit?.kind === 'pipeline'
  ) {
    const target = currentPipelineAssistantTarget(navigation.workflowEdit);
    if (target) useChatStore.getState().createTab(target);
    return;
  }

  navigation.openCommandPalette('new');
}

function resolveComposerShortcutScope(): ComposerShortcutScope | null {
  const navigation = useNavigationStore.getState();
  const chatState = useChatStore.getState();

  if (navigation.activePage === 'home') {
    return useHomeComposerStore.getState().mode === 'chat'
      ? { scope: 'home' }
      : null;
  }

  if (navigation.activePage === 'workflows-library') {
    const assistantTarget = currentPipelineAssistantTarget(
      navigation.workflowEdit,
    );
    const assistantChat = assistantTarget
      ? chatState.worktreeChats[
          pipelineAssistantChatKey(assistantTarget.worktreeId)
        ]
      : undefined;
    const assistantPanel = document.querySelector(
      '[data-testid="pipeline-chat-panel"]',
    );
    const assistantVisible =
      assistantPanel !== null && assistantPanel.getClientRects().length > 0;
    if (!assistantTarget || !assistantChat?.activeTabId || !assistantVisible) {
      return null;
    }
    return {
      scope: 'chat',
      projectId: assistantTarget.projectId,
      worktreeId: assistantTarget.worktreeId,
      chatId: assistantChat.activeTabId,
    };
  }

  if (navigation.activePage !== 'main' && navigation.activePage !== 'chat') {
    return null;
  }

  const selection = getVisibleGridSelection();
  if (!selection) {
    return null;
  }
  const worktreeChat =
    chatState.worktreeChats[`${selection.projectId}/${selection.worktreeId}`];
  if (!worktreeChat?.activeTabId) {
    return null;
  }
  return {
    scope: 'chat',
    projectId: selection.projectId,
    worktreeId: selection.worktreeId,
    chatId: worktreeChat.activeTabId,
  };
}

export interface GlobalShortcutKeyEvent extends ShortcutEventLike {
  preventDefault: () => void;
  target: EventTarget | null;
  repeat?: boolean;
  defaultPrevented?: boolean;
}

export function handleGlobalShortcutKeyDown(
  event: GlobalShortcutKeyEvent,
): void {
  if (event.isComposing) {
    return;
  }

  if (isTerminalTarget(event.target) && isShortcutEvent(event, 'f')) {
    runFindShortcut(event, () => null);
    return;
  }

  const editableSafeBinding = findEditableSafePanelShortcut(event);
  if (
    event.ctrlKey &&
    !event.metaKey &&
    isTerminalTarget(event.target) &&
    !isShortcutEvent(event, 'k') &&
    !isShortcutEvent(event, 'k', { shift: true }) &&
    editableSafeBinding === undefined
  ) {
    return;
  }

  const isCloseTabChord = isShortcutEvent(event, 'w');
  if (isCloseTabChord) {
    event.preventDefault();
  }

  const navigation = useNavigationStore.getState();

  if (isShortcutEvent(event, 'k', { shift: true })) {
    event.preventDefault();
    navigation.openSettings('shortcuts');
    return;
  }

  if (isShortcutEvent(event, 'g', { shift: true })) {
    event.preventDefault();
    if (navigation.prPickerOpen) {
      navigation.closePrPicker();
      return;
    }
    if (blockedForShownTask('open-current-pr')) return;
    openCurrentWorktreePr();
    return;
  }

  if (isShortcutEvent(event, 'k')) {
    event.preventDefault();
    if (navigation.commandPaletteOpen) {
      navigation.closeCommandPalette();
      return;
    }
    navigation.openCommandPalette();
    return;
  }

  if (isShortcutEvent(event, 'p')) {
    event.preventDefault();
    if (navigation.fileSearchPaletteOpen) {
      navigation.closeFileSearchPalette();
      return;
    }
    if (blockedForShownTask('open-file-search-palette')) return;
    const selection = useChatStore.getState().selectedWorktree;
    if (!selection) {
      return;
    }
    navigation.navigate(
      isCoworkChatTarget(selection.projectId) ? 'chat' : 'main',
    );
    navigation.openFileSearchPalette();
    return;
  }

  if (isShortcutEvent(event, ',')) {
    event.preventDefault();
    navigation.openSettings();
    return;
  }

  if (navigation.commandPaletteOpen) {
    return;
  }

  if (navigation.fileSearchPaletteOpen) {
    return;
  }

  if (navigation.prPickerOpen) {
    return;
  }

  if (navigation.settingsOpen) {
    return;
  }

  if (isMainContentCoveredByLiveShare()) {
    return;
  }

  if (navigation.appAdvisorQuickPromptOpen) {
    return;
  }

  if (runFindShortcut(event, resolveMainWindowFindFallback)) {
    return;
  }

  if (isShortcutEvent(event, 'l', { shift: true })) {
    event.preventDefault();
    navigation.openAppAdvisorQuickPrompt();
    return;
  }

  if (isShortcutEvent(event, 'l')) {
    event.preventDefault();
    if (
      isBrowserSurfaceTarget(event.target) &&
      !blockedForShownTask('focus-browser-address-bar')
    ) {
      const browserId = getActiveBrowserId();
      if (browserId !== null) {
        requestBrowserUrlFocus(browserId);
        return;
      }
    }
    useAppAdvisorStore.getState().openDialog();
    return;
  }

  const isBackChord = isBrowserHistoryShortcutEvent(event, 'ArrowLeft');
  const isForwardChord = isBrowserHistoryShortcutEvent(event, 'ArrowRight');
  if ((isBackChord || isForwardChord) && !isHistoryChordClaimed(event)) {
    if (isBrowserSurfaceTarget(event.target)) {
      const browserId = getActiveBrowserId();
      const blocked = blockedForShownTask(
        isBackChord ? 'browser-history-back' : 'browser-history-forward',
      );
      if (browserId !== null && !blocked) {
        event.preventDefault();
        const store = useBrowserStore.getState();
        void (
          isBackChord
            ? window.api.browser.back({ browserId })
            : window.api.browser.forward({ browserId })
        )
          .then((snapshot) => {
            store.applySnapshot(snapshot);
          })
          .catch(() => {});
      }
      return;
    }

    const history = useNavigationHistoryStore.getState();
    const didNavigate = isBackChord ? history.goBack() : history.goForward();
    if (didNavigate) {
      event.preventDefault();
    }
    return;
  }

  if (isShortcutEvent(event, 's') && navigation.activePage === 'main') {
    const selection = getNormalSelectedWorktree();
    if (selection) {
      const worktreeKey = `${selection.projectId}/${selection.worktreeId}`;
      const worktreeChat = useChatStore.getState().worktreeChats[worktreeKey];
      const activeTab = worktreeChat?.tabs.find(
        (tab) => tab.id === worktreeChat.activeTabId,
      );
      if (activeTab && activeTab.kind === 'file') {
        if (!desktopFileSessionController.hasSession(activeTab.id)) {
          return;
        }
        event.preventDefault();
        void desktopFileSessionController.saveTab(activeTab.id);
        return;
      }
    }
  }

  if (isEditableTarget(event.target) && isDialogTarget(event.target)) {
    return;
  }

  const pageShortcut = PAGE_SHORTCUTS.find((shortcut) =>
    isShortcutEvent(event, shortcut.key),
  );
  if (pageShortcut) {
    event.preventDefault();
    navigation.navigate(pageShortcut.page);
    return;
  }

  if (isShortcutEvent(event, 't')) {
    event.preventDefault();
    handleNewTabChord(event.target);
    return;
  }

  if (isShortcutEvent(event, 'n')) {
    event.preventDefault();
    navigation.navigate('home');
    return;
  }

  if (isShortcutEvent(event, 'u')) {
    const chatState = useChatStore.getState();
    if (navigation.activePage === 'workflows-library') {
      const assistantTarget = currentPipelineAssistantTarget(
        navigation.workflowEdit,
      );
      const assistantChat = assistantTarget
        ? chatState.worktreeChats[
            pipelineAssistantChatKey(assistantTarget.worktreeId)
          ]
        : undefined;
      const assistantPanel = document.querySelector(
        '[data-testid="pipeline-chat-panel"]',
      );
      const assistantVisible =
        assistantPanel !== null && assistantPanel.getClientRects().length > 0;
      if (assistantTarget && assistantChat?.activeTabId && assistantVisible) {
        const detail: ChatAttachmentShortcutTarget = {
          projectId: assistantTarget.projectId,
          worktreeId: assistantTarget.worktreeId,
          chatId: assistantChat.activeTabId,
        };
        event.preventDefault();
        document.dispatchEvent(
          new CustomEvent(OPEN_CHAT_ATTACHMENTS_EVENT, { detail }),
        );
      }
      return;
    }
    const selection = chatState.selectedWorktree;
    if (
      selection &&
      (navigation.activePage === 'main' || navigation.activePage === 'chat')
    ) {
      const worktreeChat =
        chatState.worktreeChats[
          `${selection.projectId}/${selection.worktreeId}`
        ];
      if (worktreeChat?.activeTabId) {
        const detail: ChatAttachmentShortcutTarget = {
          projectId: selection.projectId,
          worktreeId: selection.worktreeId,
          chatId: worktreeChat.activeTabId,
        };
        event.preventDefault();
        document.dispatchEvent(
          new CustomEvent(OPEN_CHAT_ATTACHMENTS_EVENT, { detail }),
        );
      }
    }
    return;
  }

  const isComposerOptionChord =
    isAltCodeShortcutEvent(event, 'KeyW') ||
    isAltCodeShortcutEvent(event, 'KeyM') ||
    isAltCodeShortcutEvent(event, 'KeyT');
  if (isComposerOptionChord && isTerminalTarget(event.target)) {
    return;
  }

  if (isAltCodeShortcutEvent(event, 'KeyW')) {
    if (
      navigation.activePage === 'home' &&
      useHomeComposerStore.getState().mode === 'chat'
    ) {
      if (requestWorkspacePickerOpen()) {
        event.preventDefault();
      }
    }
    return;
  }

  if (isAltCodeShortcutEvent(event, 'KeyM')) {
    const scope = resolveComposerShortcutScope();
    if (scope && requestModelPickerOpen(scope)) {
      event.preventDefault();
    }
    return;
  }

  if (isAltCodeShortcutEvent(event, 'KeyT')) {
    const scope = resolveComposerShortcutScope();
    if (scope && requestEffortLevelCycle(scope)) {
      event.preventDefault();
    }
    return;
  }

  if (isDictationShortcutEvent(event) && !isTerminalTarget(event.target)) {
    if (event.repeat === true) {
      if (heldDictation) event.preventDefault();
      return;
    }
    const scope = resolveComposerShortcutScope();
    if (scope && requestDictationPress(scope)) {
      event.preventDefault();
      heldDictation = { scope, pressedAt: Date.now() };
    }
    return;
  }

  if (isShortcutEvent(event, 'b')) {
    event.preventDefault();
    useSidebarStore.getState().toggleHidden();
    return;
  }

  if (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    (event.code === 'Backquote' || (!event.code && event.key === '`'))
  ) {
    const selection = getVisibleGridSelection();
    if (selection && !blockedForShownTask('open-terminal')) {
      event.preventDefault();
      const layoutKey = makeWorktreePanelKey(
        selection.projectId,
        selection.worktreeId,
      );
      const location = ensureTerminalPanelVisible(layoutKey);
      requestTerminalSpawn({
        projectId: selection.projectId,
        worktreeId: selection.worktreeId,
        layoutKey: location?.layoutKey ?? layoutKey,
        mode: 'ensure',
      });
    }
    return;
  }

  if (isCloseTabChord) {
    const selection = getVisibleGridSelection();
    if (
      !selection ||
      isBehindModal(
        event.target,
        document,
        getActivePanelId(
          makeWorktreePanelKey(selection.projectId, selection.worktreeId),
        ),
      )
    ) {
      return;
    }

    if (
      blockedForShownTask('close-chat-tab') &&
      getActivePanel(
        makeWorktreePanelKey(selection.projectId, selection.worktreeId),
      )?.kind === 'chat'
    )
      return;
    runCloseTabShortcut({
      projectId: selection.projectId,
      worktreeId: selection.worktreeId,
    });
    return;
  }

  if (editableSafeBinding) {
    const selection = getVisibleGridSelection();
    if (
      !selection ||
      event.defaultPrevented === true ||
      isBehindModal(
        event.target,
        document,
        getActivePanelId(
          makeWorktreePanelKey(selection.projectId, selection.worktreeId),
        ),
      )
    ) {
      return;
    }
    event.preventDefault();
    runPanelCommand(
      editableSafeBinding.id,
      makeWorktreePanelKey(selection.projectId, selection.worktreeId),
    );
    return;
  }

  if (isEditableTarget(event.target)) {
    return;
  }

  const panelBinding = PANEL_SHORTCUT_BINDINGS.find(
    (binding) =>
      binding.editableSafe !== true &&
      matchesPanelShortcutBinding(event, binding),
  );
  if (panelBinding) {
    const selection = getNormalSelectedWorktree();
    if (!selection || navigation.activePage !== 'main') {
      return;
    }
    event.preventDefault();
    runPanelCommand(
      panelBinding.id,
      makeWorktreePanelKey(selection.projectId, selection.worktreeId),
    );
    return;
  }
}

let heldDictation: { scope: ComposerShortcutScope; pressedAt: number } | null =
  null;

function releaseHeldDictation(): void {
  if (!heldDictation) return;
  const { scope, pressedAt } = heldDictation;
  heldDictation = null;
  requestDictationRelease(scope, Date.now() - pressedAt);
}

export function useGlobalShortcuts(): void {
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      handleGlobalShortcutKeyDown(event);
    }
    function handleKeyUp(event: KeyboardEvent): void {
      if (event.code === 'KeyM' || event.key === 'Control') {
        releaseHeldDictation();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', releaseHeldDictation);
    return (): void => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', releaseHeldDictation);
    };
  }, []);
}
