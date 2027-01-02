import { create } from 'zustand';
import { type WorktreeSelection } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  canNavigateToWorktreeFromSidebarItems,
  isPairedChatScope,
} from '@/lib/worktreeNavigation';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import {
  isPairedAccountUnconfirmed,
  pairedAccountGeneration,
} from '@/stores/chat/paired-computer/account-generation';
import {
  canOpenPairedComputerTask,
  isPairedComputerTaskReachable,
} from '@/stores/oneWindowStore';
import {
  closeDockedAppAdvisorForBack,
  leaveFirstJobPageForBack,
  isAppAdvisorDocked,
  useAppAdvisorStore,
} from '@/stores/appAdvisorStore';
import {
  appAdvisorShownBotReported,
  useAppAdvisorDockIntentStore,
} from '@/stores/appAdvisorDockIntent';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { readShownCustomBotId } from '@/lib/bots/bot-workspace';
import { restoreUnderDockedPage } from '@/lib/mainContentCoverLeave';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { isPageAvailable } from '@/lib/navigation/page-availability';
import {
  workflowEditKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { hostedSettingsOpenable } from '@/components/settings/hosted/hosted-settings-availability';
import {
  hostedSettingsRouteKey,
  type HostedSettingsLocation,
} from '@/components/settings/hosted/hosted-settings-location';
import {
  askNavigationGuard,
  getPluginsPresentationContextGeneration,
  runWithoutNavigationGuard,
  useNavigationStore,
  type NavigationPage,
  type PluginsPresentationLocation,
} from './navigationStore';

export interface NavigationHistoryArchivedContainer {
  workspaceId: string;
  containerId: string;
}

export interface NavigationHistoryLocation {
  page: NavigationPage;
  worktree: WorktreeSelection | null;
  archivedContainer: NavigationHistoryArchivedContainer | null;
  pairedAccountGeneration?: number;
  pluginsBrowseSectionId?: string;
  pluginsAgentTab?: true;
  pluginsPresentation?: PluginsPresentationLocation;
  pluginsContextGeneration?: number;
  workflowEdit?: { key: string; target: WorkflowEditTarget };
  hostedPage?: HostedSettingsLocation;
  hostedPageGeneration?: number;
  dockedBotId?: string;
}

export const NAVIGATION_HISTORY_MAX_ENTRIES = 250;

interface NavigationHistoryState {
  entries: NavigationHistoryLocation[];
  index: number;
  canGoBack: boolean;
  canGoForward: boolean;
  hasRecordedNavigation: boolean;
  goBack: () => boolean;
  goForward: () => boolean;
  reset: () => void;
  resetToCurrentLocation: () => void;
  replaceInitialLocation: () => boolean;
}

function locationsEqual(
  a: NavigationHistoryLocation,
  b: NavigationHistoryLocation,
): boolean {
  return (
    a.page === b.page &&
    (a.hostedPage === undefined
      ? b.hostedPage === undefined
      : b.hostedPage !== undefined &&
        hostedSettingsRouteKey(a.hostedPage.route) ===
          hostedSettingsRouteKey(b.hostedPage.route) &&
        a.hostedPage.search === b.hostedPage.search) &&
    a.pluginsAgentTab === b.pluginsAgentTab &&
    a.pluginsContextGeneration === b.pluginsContextGeneration &&
    JSON.stringify(
      a.pluginsPresentation
        ? {
            ...a.pluginsPresentation,
            scrollTop: undefined,
            browseScrollTop: undefined,
            detailReturnScrollTop: undefined,
          }
        : undefined,
    ) ===
      JSON.stringify(
        b.pluginsPresentation
          ? {
              ...b.pluginsPresentation,
              scrollTop: undefined,
              browseScrollTop: undefined,
              detailReturnScrollTop: undefined,
            }
          : undefined,
      ) &&
    (a.pluginsBrowseSectionId ?? null) === (b.pluginsBrowseSectionId ?? null) &&
    (a.worktree === null) === (b.worktree === null) &&
    (a.worktree === null ||
      (a.worktree.projectId === b.worktree?.projectId &&
        a.worktree.worktreeId === b.worktree?.worktreeId)) &&
    a.pairedAccountGeneration === b.pairedAccountGeneration &&
    (a.archivedContainer === null) === (b.archivedContainer === null) &&
    (a.archivedContainer === null ||
      (a.archivedContainer.workspaceId === b.archivedContainer?.workspaceId &&
        a.archivedContainer.containerId ===
          b.archivedContainer?.containerId)) &&
    (a.workflowEdit?.key ?? null) === (b.workflowEdit?.key ?? null) &&
    a.dockedBotId === b.dockedBotId
  );
}

function withoutDockedBot(
  location: NavigationHistoryLocation,
): NavigationHistoryLocation {
  if (location.dockedBotId === undefined) return location;
  const rest = { ...location };
  delete rest.dockedBotId;
  return rest;
}

function sameCustomizeDestination(
  a: NavigationHistoryLocation,
  b: NavigationHistoryLocation,
): boolean {
  const from = a.pluginsPresentation;
  const to = b.pluginsPresentation;
  return (
    a.page === 'plugins' &&
    b.page === 'plugins' &&
    a.dockedBotId === b.dockedBotId &&
    (!from ||
      !to ||
      a.pluginsContextGeneration === b.pluginsContextGeneration) &&
    (a.pluginsBrowseSectionId ?? null) === (b.pluginsBrowseSectionId ?? null) &&
    from?.source?.sourceId === to?.source?.sourceId &&
    from?.entry?.id === to?.entry?.id &&
    from?.entry?.skillFilePath === to?.entry?.skillFilePath
  );
}

function captureArchivedContainer(): NavigationHistoryArchivedContainer | null {
  const viewer = useArchivedContainersStore.getState().viewer;
  if (
    viewer === null ||
    isBotProjectId(viewer.workspaceId) ||
    isCoworkChatTarget(viewer.workspaceId)
  ) {
    return null;
  }
  return { workspaceId: viewer.workspaceId, containerId: viewer.containerId };
}

function reportedShownBotId(): string {
  return (
    readShownCustomBotId(
      useCurrentUiStateStore.getState().slices['appAdvisor.window'],
    ) ?? APP_ADVISOR_BOT_ID
  );
}

function dockedBotId(): string | null {
  const intent = useAppAdvisorDockIntentStore.getState();
  const docked =
    intent.docked ?? isAppAdvisorDocked(useAppAdvisorStore.getState());
  if (!docked) return null;
  return intent.botId ?? reportedShownBotId();
}

function captureCurrentLocation(): NavigationHistoryLocation {
  const location = captureUnderlyingLocation();
  const botId = dockedBotId();
  return botId === null ? location : { ...location, dockedBotId: botId };
}

function captureUnderlyingLocation(): NavigationHistoryLocation {
  const navigation = useNavigationStore.getState();
  const page = navigation.activePage;
  if (page === 'plugins') {
    const location: NavigationHistoryLocation = {
      page,
      worktree: null,
      archivedContainer: null,
      ...(navigation.pluginsPresentation
        ? {
            pluginsPresentation: navigation.pluginsPresentation,
            pluginsContextGeneration: getPluginsPresentationContextGeneration(),
          }
        : {}),
      ...(navigation.pluginsBrowseSectionId
        ? { pluginsBrowseSectionId: navigation.pluginsBrowseSectionId }
        : {}),
    };
    if (
      navigation.pendingPluginsNavigation?.kind === 'marketplace-browse' &&
      navigation.pendingPluginsNavigation.tab === 'agent'
    ) {
      location.pluginsAgentTab = true;
    }
    return location;
  }
  if (page === 'workflows-library' && navigation.workflowEdit !== undefined) {
    return {
      page,
      worktree: null,
      archivedContainer: null,
      workflowEdit: {
        key: workflowEditKey(navigation.workflowEdit),
        target: navigation.workflowEdit,
      },
    };
  }
  if (page === 'hosted-page' && navigation.hostedPageLocation !== null) {
    return {
      page,
      worktree: null,
      archivedContainer: null,
      hostedPage: navigation.hostedPageLocation,
      hostedPageGeneration: navigation.hostedPageAccountGeneration,
    };
  }
  if (page !== 'main') {
    return { page, worktree: null, archivedContainer: null };
  }
  const selected = activeChatSelection(useChatStore.getState());
  const worktree =
    selected && !isCoworkChatTarget(selected.projectId) ? selected : null;
  return {
    page,
    worktree,
    archivedContainer: page === 'main' ? captureArchivedContainer() : null,
    ...(worktree !== null &&
    isPairedChatScope(worktree.projectId, worktree.worktreeId)
      ? { pairedAccountGeneration: pairedAccountGeneration() }
      : {}),
  };
}

function isLocationNavigable(location: NavigationHistoryLocation): boolean {
  if (
    location.pluginsPresentation &&
    location.pluginsContextGeneration !==
      getPluginsPresentationContextGeneration()
  )
    return false;
  if (
    location.hostedPage !== undefined &&
    (location.hostedPageGeneration !==
      useNavigationStore.getState().hostedPageAccountGeneration ||
      !hostedSettingsOpenable())
  )
    return false;
  if (!isPageAvailable(location.page)) {
    return false;
  }
  const projectsState = useProjectsStore.getState();
  if (location.archivedContainer !== null) {
    const { workspaceId, containerId } = location.archivedContainer;
    if (!projectsState.projects.some((project) => project.id === workspaceId)) {
      return false;
    }
    const archivedState = useArchivedContainersStore.getState();
    if (
      archivedState.loadedWorkspaces[workspaceId] === true &&
      !archivedState.byWorkspace[workspaceId]?.some(
        (entry) => entry.id === containerId,
      )
    ) {
      return false;
    }
  }
  if (location.worktree === null) {
    return true;
  }
  if (
    isPairedChatScope(location.worktree.projectId, location.worktree.worktreeId)
  ) {
    return (
      location.pairedAccountGeneration === pairedAccountGeneration() &&
      canOpenPairedComputerTask(location.worktree.projectId)
    );
  }
  return canNavigateToWorktreeFromSidebarItems(
    projectsState.projects,
    location.worktree.projectId,
    location.worktree.worktreeId,
    projectsState.hasHydratedProjects,
  );
}

function isPairedLocationAwaitingAccount(
  location: NavigationHistoryLocation,
): boolean {
  return (
    location.worktree !== null &&
    isPairedChatScope(
      location.worktree.projectId,
      location.worktree.worktreeId,
    ) &&
    location.pairedAccountGeneration === pairedAccountGeneration() &&
    isPairedAccountUnconfirmed() &&
    isPairedComputerTaskReachable(location.worktree.projectId)
  );
}

let restoring = false;

let restoringDock = false;

let restoringDockRequest = 0;

let dockBotUnconfirmed = false;

let correctDockedBot = false;

let closingUnrecordedDock = false;

function applyLocation(location: NavigationHistoryLocation): void {
  restoring = true;
  try {
    runWithoutNavigationGuard(() => restoreLocation(location));
  } finally {
    queueMicrotask(() => {
      restoring = false;
    });
  }
}

function restoreLocation(location: NavigationHistoryLocation): void {
  if (
    !locationsEqual(withoutDockedBot(location), captureUnderlyingLocation())
  ) {
    if (location.dockedBotId === undefined) {
      restoreUnderlyingLocation(location);
    } else {
      restoreUnderDockedPage(() => restoreUnderlyingLocation(location));
    }
  }
  restoreDockedBot(location.dockedBotId);
}

function restoreDockedBot(botId: string | undefined): void {
  const shown = dockedBotId();
  if (botId === undefined) {
    if (shown !== null) void useAppAdvisorStore.getState().closeDockedDialog();
  } else if (shown !== botId) {
    useAppAdvisorStore.getState().openBot(botId, { docked: true });
  }
  const intent = useAppAdvisorDockIntentStore.getState();
  if (intent.docked !== null) {
    restoringDock = true;
    restoringDockRequest = intent.requests;
  }
}

function restoreUnderlyingLocation(location: NavigationHistoryLocation): void {
  const navigation = useNavigationStore.getState();
  if (location.pluginsPresentation) {
    navigation.openPluginsNavigation({
      kind: 'restore',
      location: location.pluginsPresentation,
    });
  } else if (location.pluginsAgentTab) {
    navigation.openPluginsNavigation({
      kind: 'marketplace-browse',
      query: '',
      tab: 'agent',
    });
  } else if (location.hostedPage !== undefined) {
    navigation.openHostedPage(location.hostedPage.route, {
      search: location.hostedPage.search,
      hash: location.hostedPage.hash,
    });
  } else {
    navigation.navigate(location.page);
  }
  if (location.page === 'workflows-library') {
    navigation.replaceWorkflowEdit(location.workflowEdit?.target ?? null);
  }
  navigation.setPluginsBrowseSectionId(
    location.page === 'plugins'
      ? (location.pluginsBrowseSectionId ?? null)
      : null,
  );
  if (location.page === 'main') {
    if (location.worktree) {
      useChatStore
        .getState()
        .selectWorktree(
          location.worktree.projectId,
          location.worktree.worktreeId,
        );
    } else {
      useChatStore.getState().deselectWorktree();
    }
  }
  const archivedStore = useArchivedContainersStore.getState();
  if (location.archivedContainer !== null) {
    archivedStore.openViewer(
      location.archivedContainer.workspaceId,
      location.archivedContainer.containerId,
    );
    useProjectsStore
      .getState()
      .requestScrollToWorktree(
        location.archivedContainer.workspaceId,
        location.archivedContainer.containerId,
      );
  } else {
    archivedStore.closeViewer();
  }
}

function moveTo(entries: NavigationHistoryLocation[], target: number): void {
  useNavigationHistoryStore.setState({
    entries,
    index: target,
    canGoBack: target > 0,
    canGoForward: target < entries.length - 1,
  });
  applyLocation(entries[target]);
}

interface PlannedStep {
  entries: NavigationHistoryLocation[];
  index: number;
  target: number | null;
}

function planStep(
  state: Pick<NavigationHistoryState, 'entries' | 'index'>,
  direction: -1 | 1,
): PlannedStep {
  const entries = state.entries.map((location): NavigationHistoryLocation => {
    const page: string = location.page;
    return page === 'agents'
      ? { ...location, page: 'plugins', pluginsAgentTab: true }
      : location;
  });
  let index = state.index;
  let target = index + direction;
  while (target >= 0 && target < entries.length) {
    if (isPairedLocationAwaitingAccount(entries[target])) {
      return { entries, index, target: null };
    }
    if (isLocationNavigable(entries[target])) {
      return { entries, index, target };
    }
    entries.splice(target, 1);
    if (target < index) {
      index -= 1;
    }
    if (direction === -1) {
      target -= 1;
    }
  }
  return { entries, index, target: null };
}

function step(direction: -1 | 1): boolean {
  const state = useNavigationHistoryStore.getState();
  const planned = planStep(state, direction);
  if (planned.target === null) {
    if (planned.entries.length !== state.entries.length) {
      useNavigationHistoryStore.setState({
        entries: planned.entries,
        index: planned.index,
        canGoBack: planned.index > 0,
        canGoForward: planned.index < planned.entries.length - 1,
      });
    }
    return false;
  }
  const decision = askNavigationGuard(planned.entries[planned.target].page);
  if (typeof decision === 'boolean') {
    if (!decision) return false;
    moveTo(planned.entries, planned.target);
    return true;
  }
  void decision.then(
    (allowed) => {
      const current = useNavigationHistoryStore.getState();
      if (
        !allowed ||
        current.index !== state.index ||
        current.entries.length !== state.entries.length
      ) {
        return;
      }
      const replanned = planStep(current, direction);
      if (replanned.target !== null) {
        moveTo(replanned.entries, replanned.target);
      }
    },
    () => undefined,
  );
  return false;
}

export function backClosesDockedPage(): boolean {
  if (!isAppAdvisorDocked(useAppAdvisorStore.getState())) return false;
  const { entries, index, canGoBack } = useNavigationHistoryStore.getState();
  return !canGoBack || entries[index]?.dockedBotId === undefined;
}

export function closeDockedPageForBack(): ReturnType<
  typeof closeDockedAppAdvisorForBack
> {
  closingUnrecordedDock = true;
  const close = closeDockedAppAdvisorForBack();
  if (close === null) {
    closingUnrecordedDock = false;
    return null;
  }
  void close.then((outcome) => {
    if (outcome !== 'closed') closingUnrecordedDock = false;
  });
  return close;
}

export function isBackAvailable(
  canGoBack: boolean,
  appAdvisorDocked: boolean,
  firstJobOpening: boolean,
): boolean {
  return canGoBack || appAdvisorDocked || firstJobOpening;
}

export const useNavigationHistoryStore = create<NavigationHistoryState>(
  (set, get) => ({
    entries: [],
    index: -1,
    canGoBack: false,
    canGoForward: false,
    hasRecordedNavigation: false,
    goBack: (): boolean => {
      if (leaveFirstJobPageForBack()) return true;
      if (backClosesDockedPage() && closeDockedPageForBack() !== null) {
        return true;
      }
      return step(-1);
    },
    goForward: (): boolean => step(1),
    reset: (): void => {
      set({
        entries: [],
        index: -1,
        canGoBack: false,
        canGoForward: false,
        hasRecordedNavigation: false,
      });
    },
    resetToCurrentLocation: (): void => {
      const location = captureCurrentLocation();
      set({
        entries: [location],
        index: 0,
        canGoBack: false,
        canGoForward: false,
        hasRecordedNavigation: false,
      });
    },
    replaceInitialLocation: (): boolean => {
      const state = get();
      if (
        state.hasRecordedNavigation ||
        state.entries.length !== 1 ||
        state.index !== 0
      ) {
        return false;
      }
      const location = captureCurrentLocation();
      set({
        entries: [location],
        index: 0,
        canGoBack: false,
        canGoForward: false,
      });
      return true;
    },
  }),
);

function dropRefusedOpen(refusedBotId: string | null): void {
  const state = useNavigationHistoryStore.getState();
  const current = state.entries[state.index];
  const recordedByRefusedOpen =
    current?.dockedBotId !== undefined &&
    (refusedBotId === null || current.dockedBotId === refusedBotId) &&
    !isAppAdvisorDocked(useAppAdvisorStore.getState());
  if (state.index <= 0 || !recordedByRefusedOpen) {
    return;
  }
  const entries = state.entries.filter((_, i) => i !== state.index);
  const index = state.index - 1;
  useNavigationHistoryStore.setState({
    entries,
    index,
    canGoBack: index > 0,
    canGoForward: index < entries.length - 1,
  });
}

function rewriteCurrentEntry(location: NavigationHistoryLocation): void {
  const state = useNavigationHistoryStore.getState();
  if (state.index < 0) return;
  const entries = [...state.entries];
  entries[state.index] = location;
  useNavigationHistoryStore.setState({ entries });
}

function commitCurrentLocation(mode: CommitMode): void {
  const location = captureCurrentLocation();
  const state = useNavigationHistoryStore.getState();
  const current = state.index >= 0 ? state.entries[state.index] : undefined;
  const correctingDockedBot = correctDockedBot;
  correctDockedBot = false;
  const closedUnrecordedDock = closingUnrecordedDock;
  closingUnrecordedDock = false;
  if (current && locationsEqual(current, location)) {
    if (
      current.workflowEdit?.target !== location.workflowEdit?.target ||
      current.pluginsPresentation?.scrollTop !==
        location.pluginsPresentation?.scrollTop
    ) {
      rewriteCurrentEntry(location);
    }
    return;
  }
  if (current && !restoring && sameCustomizeDestination(current, location)) {
    rewriteCurrentEntry(location);
    return;
  }
  if (mode === 'replace' && !restoring && current) {
    const entries = [...state.entries];
    entries[state.index] = location;
    useNavigationHistoryStore.setState({
      entries,
      hasRecordedNavigation: true,
    });
    return;
  }
  const onlyDockChanged =
    current !== undefined &&
    locationsEqual(withoutDockedBot(current), withoutDockedBot(location));
  if (restoring || (restoringDock && onlyDockChanged)) {
    if (state.index >= 0) {
      const previous = state.entries[state.index - 1];
      if (previous !== undefined && locationsEqual(previous, location)) {
        const entries = state.entries.filter((_, i) => i !== state.index);
        const index = state.index - 1;
        useNavigationHistoryStore.setState({
          entries,
          index,
          canGoBack: index > 0,
          canGoForward: index < entries.length - 1,
        });
      } else {
        const entries = [...state.entries];
        entries[state.index] = location;
        useNavigationHistoryStore.setState({ entries });
      }
    }
    return;
  }
  restoringDock = false;
  if (
    correctingDockedBot &&
    onlyDockChanged &&
    current.dockedBotId !== undefined &&
    location.dockedBotId !== undefined
  ) {
    rewriteCurrentEntry(location);
    return;
  }
  if (
    closedUnrecordedDock &&
    current?.dockedBotId !== undefined &&
    location.dockedBotId === undefined &&
    locationsEqual(withoutDockedBot(current), location)
  ) {
    const entries = [
      ...state.entries.slice(0, state.index),
      location,
      ...state.entries.slice(state.index),
    ];
    useNavigationHistoryStore.setState({
      entries,
      canGoBack: state.index > 0,
      canGoForward: true,
      hasRecordedNavigation: true,
    });
    return;
  }
  if (
    current?.dockedBotId !== undefined &&
    location.dockedBotId === undefined &&
    state.index > 0 &&
    locationsEqual(withoutDockedBot(current), location) &&
    locationsEqual(state.entries[state.index - 1], location)
  ) {
    useNavigationHistoryStore.setState({
      index: state.index - 1,
      canGoBack: state.index - 1 > 0,
      canGoForward: true,
    });
    return;
  }
  let entries = [...state.entries.slice(0, state.index + 1), location];
  if (entries.length > NAVIGATION_HISTORY_MAX_ENTRIES) {
    entries = entries.slice(entries.length - NAVIGATION_HISTORY_MAX_ENTRIES);
  }
  useNavigationHistoryStore.setState({
    entries,
    index: entries.length - 1,
    canGoBack: entries.length > 1,
    canGoForward: false,
    hasRecordedNavigation: true,
  });
}

type CommitMode = 'push' | 'replace';

let pendingCommitMode: CommitMode | null = null;

function scheduleCommit(mode: CommitMode = 'push'): void {
  const scheduled = pendingCommitMode !== null;
  pendingCommitMode =
    pendingCommitMode === 'push' || mode === 'push' ? 'push' : 'replace';
  if (scheduled) {
    return;
  }
  queueMicrotask(() => {
    const commitMode = pendingCommitMode ?? 'push';
    pendingCommitMode = null;
    commitCurrentLocation(commitMode);
  });
}

export function initNavigationHistoryTracking(): () => void {
  useNavigationHistoryStore.getState().resetToCurrentLocation();
  const initialNavigation = useNavigationStore.getState();
  let lastPage = initialNavigation.activePage;
  let lastPluginsBrowseSectionId = initialNavigation.pluginsBrowseSectionId;
  let lastPluginsPresentation = initialNavigation.pluginsPresentation;
  let lastWorkflowEdit = initialNavigation.workflowEdit;
  let lastHostedPage = initialNavigation.hostedPageLocation;
  let lastReplaceCount = initialNavigation.workflowEditReplaceCount;
  let lastHostedPageReplaceCount = initialNavigation.hostedPageReplaceCount;
  const unsubscribeNavigation = useNavigationStore.subscribe((state) => {
    const replaced =
      state.workflowEditReplaceCount !== lastReplaceCount ||
      state.hostedPageReplaceCount !== lastHostedPageReplaceCount;
    lastReplaceCount = state.workflowEditReplaceCount;
    lastHostedPageReplaceCount = state.hostedPageReplaceCount;
    if (
      state.activePage !== lastPage ||
      state.pluginsBrowseSectionId !== lastPluginsBrowseSectionId ||
      state.pluginsPresentation !== lastPluginsPresentation ||
      state.workflowEdit !== lastWorkflowEdit ||
      state.hostedPageLocation !== lastHostedPage
    ) {
      lastPage = state.activePage;
      lastHostedPage = state.hostedPageLocation;
      lastPluginsBrowseSectionId = state.pluginsBrowseSectionId;
      lastPluginsPresentation = state.pluginsPresentation;
      lastWorkflowEdit = state.workflowEdit;
      scheduleCommit(replaced ? 'replace' : 'push');
    }
  });
  let lastSelection = useChatStore.getState().selectedWorktree;
  let lastPairedChat = useChatStore.getState().pairedChatSelection;
  const unsubscribeChat = useChatStore.subscribe((state) => {
    if (
      state.selectedWorktree !== lastSelection ||
      state.pairedChatSelection !== lastPairedChat
    ) {
      lastSelection = state.selectedWorktree;
      lastPairedChat = state.pairedChatSelection;
      scheduleCommit();
    }
  });
  let lastDockedBotId = dockedBotId();
  let lastRefusals = useAppAdvisorDockIntentStore.getState().refusals;
  const onDockInputChanged = (): void => {
    const botId = dockedBotId();
    const intent = useAppAdvisorDockIntentStore.getState();
    if (botId !== null && lastDockedBotId === null && intent.botId === null) {
      dockBotUnconfirmed = true;
    } else if (botId === null) {
      dockBotUnconfirmed = false;
    }
    if (intent.refusals !== lastRefusals) {
      lastRefusals = intent.refusals;
      if (!restoringDock) dropRefusedOpen(intent.refusedBotId);
    }
    if (
      intent.docked === null &&
      intent.botId !== null &&
      intent.botId === reportedShownBotId()
    ) {
      appAdvisorShownBotReported(intent.botId);
      return;
    }
    if (restoringDock && intent.requests !== restoringDockRequest) {
      restoringDock = false;
    }
    if (restoringDock && intent.docked === null) {
      scheduleCommit();
      queueMicrotask(() => {
        restoringDock = false;
      });
    }
    if (botId !== lastDockedBotId) {
      lastDockedBotId = botId;
      scheduleCommit();
    }
  };
  let lastReportedBotId = reportedShownBotId();
  let lastWindowSlice: unknown =
    useCurrentUiStateStore.getState().slices['appAdvisor.window'];
  const unsubscribeReportedBot = useCurrentUiStateStore.subscribe((state) => {
    const slice: unknown = state.slices['appAdvisor.window'];
    if (slice === lastWindowSlice) return;
    lastWindowSlice = slice;
    if (dockBotUnconfirmed) {
      dockBotUnconfirmed = false;
      correctDockedBot = true;
      scheduleCommit();
    }
    const reported = reportedShownBotId();
    appAdvisorShownBotReported(reported);
    if (reported === lastReportedBotId) return;
    lastReportedBotId = reported;
    onDockInputChanged();
  });
  const unsubscribeDockIntent =
    useAppAdvisorDockIntentStore.subscribe(onDockInputChanged);
  const unsubscribeDock = useAppAdvisorStore.subscribe(onDockInputChanged);
  const viewerKey = (
    viewer: { workspaceId: string; containerId: string } | null,
  ): string | null =>
    viewer === null ? null : `${viewer.workspaceId}\0${viewer.containerId}`;
  let lastViewerKey = viewerKey(useArchivedContainersStore.getState().viewer);
  const unsubscribeArchived = useArchivedContainersStore.subscribe((state) => {
    const key = viewerKey(state.viewer);
    if (key !== lastViewerKey) {
      lastViewerKey = key;
      scheduleCommit();
    }
  });
  return (): void => {
    unsubscribeNavigation();
    unsubscribeChat();
    unsubscribeArchived();
    unsubscribeReportedBot();
    unsubscribeDockIntent();
    unsubscribeDock();
    restoringDock = false;
    dockBotUnconfirmed = false;
    correctDockedBot = false;
    closingUnrecordedDock = false;
  };
}
