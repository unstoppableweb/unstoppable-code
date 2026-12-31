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

/** Archived-container viewer target participating in history. */
export interface NavigationHistoryArchivedContainer {
  workspaceId: string;
  containerId: string;
}

/**
 * One place the user has been. A location is the active page plus — for the
 * worktree surface (`main`) — the selected worktree, so moving
 * between worktrees is a history step just like moving between pages. An
 * open archived-worktree viewer on the main page is part of the location too
 * (it behaves like a page), so back/forward re-opens/dismisses it.
 */
export interface NavigationHistoryLocation {
  page: NavigationPage;
  worktree: WorktreeSelection | null;
  archivedContainer: NavigationHistoryArchivedContainer | null;
  /**
   * For a paired computer's task (CAN-8042): the paired account generation
   * it was opened under. Another account's sign-in retires the entry.
   */
  pairedAccountGeneration?: number;
  /** Present when this location is a Marketplace category detail page. */
  pluginsBrowseSectionId?: string;
  /** Restores the type context of a retired Agents location. */
  pluginsAgentTab?: true;
  pluginsPresentation?: PluginsPresentationLocation;
  pluginsContextGeneration?: number;
  /**
   * The Library's edit shell (CAN-4072). `key` is the item's identity, so a
   * section change rewrites `target` in place instead of adding a step. The
   * entry stays navigable after the item is deleted: the shell shows that
   * it was not found.
   */
  workflowEdit?: { key: string; target: WorkflowEditTarget };
  /**
   * The `hosted-page` page's route and page state (an organization's
   * Timeline, Statistics or Digests, or your own Digests), so each one is
   * its own step.
   */
  hostedPage?: HostedSettingsLocation;
  /** The account generation `hostedPage` was recorded under. */
  hostedPageGeneration?: number;
  /**
   * The Bot the docked Bot page shows over the rest of the location, so
   * opening a Bot, or another one, is a step of its own and Back and
   * Forward close and reopen it. Absent while the page isn't docked.
   */
  dockedBotId?: string;
}

/**
 * Hard cap on retained history entries. Deliberately far beyond what a user
 * could realistically walk back through in one session — its only job is to
 * bound memory if the app stays open for weeks. When the cap is reached the
 * oldest entries are dropped.
 */
export const NAVIGATION_HISTORY_MAX_ENTRIES = 250;

interface NavigationHistoryState {
  /** Ordered visited locations; `index` points at the current one. */
  entries: NavigationHistoryLocation[];
  index: number;
  canGoBack: boolean;
  canGoForward: boolean;
  hasRecordedNavigation: boolean;
  goBack: () => boolean;
  goForward: () => boolean;
  /** Clears all history (used by tests and tracking re-init). */
  reset: () => void;
  /** Replaces history with the app's current location. */
  resetToCurrentLocation: () => void;
  /** Replaces the untouched startup entry, preserving any real navigation. */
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

/** The location under the docked Bot page. */
function withoutDockedBot(
  location: NavigationHistoryLocation,
): NavigationHistoryLocation {
  if (location.dockedBotId === undefined) return location;
  const rest = { ...location };
  delete rest.dockedBotId;
  return rest;
}

/** Refinements on the same Customize page replace its history snapshot. */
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

/**
 * The archived-container viewer participates in main-page history when it
 * targets a code workspace (work-entry viewers belong to the chat page /
 * Bot renderer, which history intentionally leaves alone).
 */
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

/** The Bot the Bot renderer last reported it shows; the default Bot when none. */
function reportedShownBotId(): string {
  return (
    readShownCustomBotId(
      useCurrentUiStateStore.getState().slices['appAdvisor.window'],
    ) ?? APP_ADVISOR_BOT_ID
  );
}

/**
 * The Bot the docked page shows, or will once main answers what this window
 * asked; null while the page isn't docked or about to be.
 */
function dockedBotId(): string | null {
  const intent = useAppAdvisorDockIntentStore.getState();
  const docked =
    intent.docked ?? isAppAdvisorDocked(useAppAdvisorStore.getState());
  if (!docked) return null;
  return intent.botId ?? reportedShownBotId();
}

/**
 * Snapshot the current location: what the docked Bot page shows, over the
 * page under it.
 */
function captureCurrentLocation(): NavigationHistoryLocation {
  const location = captureUnderlyingLocation();
  const botId = dockedBotId();
  return botId === null ? location : { ...location, dockedBotId: botId };
}

/**
 * Snapshot the location from the navigation + chat stores. The
 * selected worktree only participates on the worktree surface — every other
 * page keeps `selectedWorktree` around as background state (MainPage stays
 * mounted), and cowork chat targets are the `chat` page's own concern.
 */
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
  // A paired computer's task open here (CAN-8042) is a step as a task is.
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
  // Another account's organization page is skipped and pruned, and so is
  // every hosted page in a window that can't open hosted settings.
  if (
    location.hostedPage !== undefined &&
    (location.hostedPageGeneration !==
      useNavigationStore.getState().hostedPageAccountGeneration ||
      !hostedSettingsOpenable())
  )
    return false;
  // A page switched off since it was recorded is skipped and pruned like a
  // vanished worktree, so back/forward land on the next reachable entry
  // instead of recording the navigation fallback as a duplicate step.
  if (!isPageAvailable(location.page)) {
    return false;
  }
  const projectsState = useProjectsStore.getState();
  if (location.archivedContainer !== null) {
    const { workspaceId, containerId } = location.archivedContainer;
    if (!projectsState.projects.some((project) => project.id === workspaceId)) {
      return false;
    }
    // With the workspace's summaries loaded, a missing container means it was
    // restored or permanently deleted; before they load, assume it exists.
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
  // Restoring one opens it as the paired chat, which needs the switch on,
  // the computer still paired, and the account it was opened under.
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
    // An unpaired computer, a sign-out or the switch off prune it instead.
    isPairedComputerTaskReachable(location.worktree.projectId)
  );
}

/**
 * True while `goBack`/`goForward` is applying a location to the app stores.
 * The tracking subscription uses it to fold the resulting store changes into
 * the existing entry instead of pushing new ones.
 */
let restoring = false;

/** True while main hasn't answered the dock request a restore made. */
let restoringDock = false;

/** The dock request count when the restore made its request. */
let restoringDockRequest = 0;

/**
 * True from a dock opening without a named Bot until the Bot renderer next
 * reports: until then the Bot recorded for it is the one the renderer last
 * reported, which may be stale, and the report corrects that entry.
 */
let dockBotUnconfirmed = false;

/** The next commit corrects the current entry's docked Bot in place. */
let correctDockedBot = false;

/**
 * Set by an outright close of a docked page history holds no step for: the
 * close records the page under it as the step before, so Forward reopens it.
 */
let closingUnrecordedDock = false;

/**
 * Apply a history location to the app stores. `step` asked the navigation
 * guard before it got here, so nothing in the restore asks again.
 */
function applyLocation(location: NavigationHistoryLocation): void {
  restoring = true;
  try {
    runWithoutNavigationGuard(() => restoreLocation(location));
  } finally {
    // Store subscriptions fire synchronously inside the calls above, and the
    // tracking commit is microtask-coalesced — clear the flag after that
    // commit has run so restore-driven changes never push entries.
    queueMicrotask(() => {
      restoring = false;
    });
  }
}

function restoreLocation(location: NavigationHistoryLocation): void {
  // A step that only opens, switches or closes the docked Bot page leaves
  // the page under it alone: restoring that page would leave the dock.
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

/** Opens the location's Bot on the docked page, or closes the page. */
function restoreDockedBot(botId: string | undefined): void {
  const shown = dockedBotId();
  if (botId === undefined) {
    if (shown !== null) void useAppAdvisorStore.getState().closeDockedDialog();
  } else if (shown !== botId) {
    useAppAdvisorStore.getState().openBot(botId, { docked: true });
  }
  // Main answers after the restore's own commit: until it does, what it
  // answers (a Bot refused since) rewrites this entry, as a restore does.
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
  // Apply the archived-viewer part of the location LAST so it overlays the
  // restored selection: re-open the viewer for viewer locations (scrolling
  // its sidebar row into view, matching worktree selections), dismiss it
  // otherwise.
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

/** Moves to `target` and applies its location. */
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
  /** History with the unreachable entries passed over removed. */
  entries: NavigationHistoryLocation[];
  /** Position of the current entry within `entries`. */
  index: number;
  /** Entry to move to, or null when none is reachable. */
  target: number | null;
}

/**
 * Finds the next reachable entry in `direction`, pruning the entries whose
 * worktree or page no longer exists on the way.
 */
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
    // A paired task waiting on an account check isn't gone: the step is
    // refused and the entry kept, so it opens once the account is confirmed.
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
    // After the splice the next candidate sits at `target` when moving
    // forward (later entries shifted left) and at `target - 1` when moving
    // back (earlier entries kept their positions).
    if (direction === -1) {
      target -= 1;
    }
  }
  return { entries, index, target: null };
}

/**
 * Step `direction` through history, skipping (and pruning) entries whose
 * worktree no longer exists. Returns whether a move happened.
 *
 * The navigation guard is asked before the index moves (CAN-4072), so a
 * refused step leaves history where it was. A deferred answer returns
 * `false` now and moves once allowed, unless the user moved elsewhere in the
 * meantime. It then plans again from the history as it is by then, since a
 * save from the prompt may have replaced the current entry.
 */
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

/**
 * Whether Back closes the docked Bot page outright (CAN-9059) rather than
 * stepping history: only while history holds no step to leave it by, as when
 * the page was docked before history started.
 */
export function backClosesDockedPage(): boolean {
  if (!isAppAdvisorDocked(useAppAdvisorStore.getState())) return false;
  const { entries, index, canGoBack } = useNavigationHistoryStore.getState();
  return !canGoBack || entries[index]?.dockedBotId === undefined;
}

/**
 * Back's outright close of the docked page (`backClosesDockedPage`), for
 * every Back input in this window. Null when the page isn't docked;
 * otherwise main's outcome for the close.
 */
export function closeDockedPageForBack(): ReturnType<
  typeof closeDockedAppAdvisorForBack
> {
  closingUnrecordedDock = true;
  const close = closeDockedAppAdvisorForBack();
  if (close === null) {
    closingUnrecordedDock = false;
    return null;
  }
  // Main may change nothing (`refused`, `already_hidden`): then no commit
  // consumes the flag, and a later close must not read as this one.
  void close.then((outcome) => {
    if (outcome !== 'closed') closingUnrecordedDock = false;
  });
  return close;
}

/**
 * Whether Back does something: history can step back, or Back would close
 * the docked Orchestrator page (`isAppAdvisorDocked`, CAN-9059). The
 * titlebar button and the agent-facing UI snapshot both use this, so they
 * can't drift.
 */
export function isBackAvailable(
  canGoBack: boolean,
  appAdvisorDocked: boolean,
): boolean {
  return canGoBack || appAdvisorDocked;
}

export const useNavigationHistoryStore = create<NavigationHistoryState>(
  (set, get) => ({
    entries: [],
    index: -1,
    canGoBack: false,
    canGoForward: false,
    hasRecordedNavigation: false,
    goBack: (): boolean => {
      // History records the docked Bot page, so Back steps off it like any
      // location. Only a dock history holds no step for closes outright
      // (CAN-9059); a refused close (main's placement moved on) changes
      // nothing, and the next press acts on the synced state.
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

/**
 * Main answered a docked open without docking the page: drop the step that
 * open recorded, so neither Back nor Forward offers a Bot main refused.
 */
function dropRefusedOpen(refusedBotId: string | null): void {
  const state = useNavigationHistoryStore.getState();
  const current = state.entries[state.index];
  // An open that named no Bot recorded whichever Bot the page last showed.
  // A failed request never synced the window state, so a page still docked
  // (on the Bot that open asked for again) keeps its entry.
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

/** Rewrites the current entry to `location` without moving. */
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
  // One-shot flags belong to this commit, whichever branch it takes.
  const correctingDockedBot = correctDockedBot;
  correctDockedBot = false;
  const closedUnrecordedDock = closingUnrecordedDock;
  closingUnrecordedDock = false;
  if (current && locationsEqual(current, location)) {
    // Same item in the edit shell: keep its latest section for restore.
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
    // `replaceWorkflowEdit` (a draft saved, a duplicate opened) stands in
    // for the item already recorded rather than being a step of its own.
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
  if (
    restoring ||
    // While main answers a restore's dock request, only the dock can land
    // somewhere else; any other change is the person navigating on.
    (restoringDock && onlyDockChanged)
  ) {
    // A restore landed somewhere other than the recorded entry (e.g. the
    // worktree vanished mid-flight). Rewrite the current entry to reality
    // instead of growing the stack.
    if (state.index >= 0) {
      const previous = state.entries[state.index - 1];
      if (previous !== undefined && locationsEqual(previous, location)) {
        // A refused dock landed back on the step before: merge them, so
        // Back from here isn't a press that changes nothing.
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
    // The Bot renderer's first report after an open that named no Bot: the
    // entry recorded the Bot it showed before, so correct it in place.
    rewriteCurrentEntry(location);
    return;
  }
  if (
    closedUnrecordedDock &&
    current?.dockedBotId !== undefined &&
    location.dockedBotId === undefined &&
    locationsEqual(withoutDockedBot(current), location)
  ) {
    // Back closed a docked page with no step before it: record the page
    // under it as that step, so Forward reopens the Bot and Back from here
    // goes on to whatever came before.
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
    // The docked Bot page closed back onto the location it was opened from
    // (the Back chord inside the page, its close): that is a step back, so
    // Forward reopens it.
    useNavigationHistoryStore.setState({
      index: state.index - 1,
      canGoBack: state.index - 1 > 0,
      canGoForward: true,
    });
    return;
  }
  // Standard branch-truncating push: navigating after going back discards
  // the forward tail, matching browser history semantics.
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

/**
 * How the pending commit records its location: `replace` only when every
 * change since the last commit came from `replaceWorkflowEdit`.
 */
type CommitMode = 'push' | 'replace';

let pendingCommitMode: CommitMode | null = null;

function scheduleCommit(mode: CommitMode = 'push'): void {
  const scheduled = pendingCommitMode !== null;
  pendingCommitMode =
    pendingCommitMode === 'push' || mode === 'push' ? 'push' : 'replace';
  if (scheduled) {
    return;
  }
  // Microtask coalescing: a single user navigation often mutates both stores
  // (page change + worktree selection) in the same tick; commit once after
  // both have settled so intermediate states never become history entries.
  queueMicrotask(() => {
    const commitMode = pendingCommitMode ?? 'push';
    pendingCommitMode = null;
    commitCurrentLocation(commitMode);
  });
}

/**
 * Start recording navigation history. Subscribes to the navigation and chat
 * stores rather than instrumenting call sites, so every navigation path —
 * sidebar clicks, keyboard shortcuts, deep links, and App Advisor
 * `navigation.*` / `worktree.select` actions — is captured through the same
 * funnel. History is intentionally in-memory only; it starts empty on every
 * launch and is never persisted.
 *
 * Returns an unsubscribe/cleanup function.
 */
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
  // The docked Bot page: its placement, the Bot a request named and the Bot
  // the Bot renderer reports.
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
    // Main answered an open of the Bot the page already shows: no report will
    // name it again, so stop waiting for one.
    if (
      intent.docked === null &&
      intent.botId !== null &&
      intent.botId === reportedShownBotId()
    ) {
      // Clearing the intent notifies this store again, synchronously: that
      // nested call runs the checks below against the cleared intent.
      appAdvisorShownBotReported(intent.botId);
      return;
    }
    // A newer dock request than the restore's ends its wait either way.
    if (restoringDock && intent.requests !== restoringDockRequest) {
      restoringDock = false;
    }
    if (restoringDock && intent.docked === null) {
      // Main answered the restore's request: commit what it answered as the
      // restore's landing, then record later changes as steps again.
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
    // Any report after an open that named no Bot says which Bot it shows.
    if (dockBotUnconfirmed) {
      dockBotUnconfirmed = false;
      correctDockedBot = true;
      scheduleCommit();
    }
    const reported = reportedShownBotId();
    // A report naming the Bot a request waits for ends the wait, changed or not.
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
    // Track open/close and container identity only — tab/chat switches inside
    // the viewer replace the viewer object but are not navigation steps.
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
