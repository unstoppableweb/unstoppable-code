/**
 * Browser-panel activation bridge — routes `requestBrowserPanel(...)`
 * requests (dev-server `Open`, App Advisor browser actions, `open-requested`
 * push events) into the panel grid. Browser panels are repeatable and each
 * binds exactly one session, so every request targets an EXACT browser id:
 *
 * - an already-bound panel for that id anywhere in the worktree's layout
 *   family is selected and focused for user requests, or left in place for
 *   background agent requests;
 * - otherwise a bound Browser panel is added for the chat that owns it: the
 *   origin chat, or for a popup or new tab the chat of the page that opened
 *   it, beside that page. It goes in Minimal mode's Side Panel, or adjacent
 *   to the owning chat (existing side group holding files/browsers, else a
 *   right split of that chat's group). Background agent requests never fall
 *   back to a group that holds chat tabs, which would show the page in every
 *   chat: a known chat's page reuses its side group or opens in a new split
 *   right of it, and only a page of no chat takes any group without chats;
 *   the active group is the last resort only when nothing else can
 *   hold it. A `'content-panel'`
 *   request (a script's dev-server `Open`) instead lands where a pipeline run
 *   opened from the Activity list does: the most recently used chat group,
 *   never the group of the control that was clicked, and the panel is then
 *   revealed like any content panel;
 * - a page for a chat of this window that isn't selected (an agent's page in
 *   the chat that asked for it), new or already open, stays in that chat out
 *   of view, never moved to the selected chat: it is remembered as that
 *   chat's tab in its group, whose side view opens when the chat is selected
 *   again, and a group added for it stays folded until then;
 * - a worktree whose panel layout is not available yet QUEUES the request
 *   and flushes it as soon as the layout appears;
 * - the activated browser is explicitly made the worktree's active browser,
 *   without moving logical or DOM focus for background agent requests;
 * - a window that cannot host the in-app browser (one that shows another
 *   computer) refuses every request, including queued ones replayed later.
 *
 * The target browser id is marked PENDING for the whole select/insert window
 * so the lifecycle coordinator (`browser-panel-sync.ts`) and migration
 * reconciliation can never treat the not-yet-bound session as an orphan. A
 * failed insertion is reported to the caller. The caller that created a new
 * session can then roll back that session without ever destroying an
 * existing target.
 *
 * Like `chat-panel-sync`, this deliberately lives OUTSIDE the stores and is
 * installed idempotently from `PanelGridSurface`.
 */
import { subscribeBrowserPanelActivation } from '@/lib/browserPanelActivation';
import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';
import { isBrowserPageCovered } from '@/lib/browserNativeOverlay';
import type { BrowserPanelActivationTarget } from '@/lib/browserPanelActivation';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  isMainContentCoveredByAppAdvisorDock,
  isMainContentCoveredByLiveShare,
} from '@/stores/mainContentCover';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarPageHandoffStore } from '@/stores/sidebarPageHandoffStore';
import { selectBrowserHandoff, useBrowserStore } from '@/stores/browserStore';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  isAuxPanelLayoutKey,
  isTabScopedOut,
  makeWorktreePanelKey,
  rememberChatSideViewOpen,
  usePanelLayoutStore,
  type PanelInstanceLocation,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { browserPanelIdFor } from './browser-panel-identity';
import { revealPanel } from './panel-reveal';
import {
  createChatSiblingGroupToRight,
  pickContentTargetGroupId,
  pickReusableChatSiblingGroupId,
  rollbackCreatedChatSiblingGroup,
} from './sibling-panel-placement';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import {
  ensureMinimalDestination,
  removeMinimalDestinationProbe,
} from './minimal-layout';

let installed = false;
let unsubscribeActivation: (() => void) | null = null;
let unsubscribeLayouts: (() => void) | null = null;

/**
 * Browser ids whose activation is in flight (registered before their
 * snapshot/panel is published, cleared once the panel is bound or the
 * request is abandoned). Consulted by the lifecycle coordinator so a
 * session mid-activation is never destroyed as an orphan.
 */
const pendingActivations = new Map<string, number>();

/** Queued requests per worktree key, waiting for the panel layout. */
const queuedTargets = new Map<string, BrowserPanelActivationTarget[]>();
type QueuedActivationTimeout = ReturnType<typeof globalThis.setTimeout>;
const queuedTargetTimeouts = new Map<
  BrowserPanelActivationTarget,
  QueuedActivationTimeout
>();
const QUEUED_ACTIVATION_TIMEOUT_MS = 10_000;

/**
 * Pages kept for a chat that wasn't selected, in a folded group whose open
 * state doesn't follow the chat (it also holds tabs that don't belong to a
 * chat), by browser id. The group opens once, when that chat is selected.
 */
/**
 * Groups added for a page of a chat that wasn't selected whose fold another
 * group's maximize refused, by `${layoutKey}\u0000${groupId}`. Folded once the
 * maximize ends, unless the group goes away, is folded or shows something
 * for the selected chat first.
 */
const pendingFolds = new Map<
  string,
  {
    readonly layoutKey: string;
    readonly groupId: string;
    readonly chatTabId: string;
  }
>();

/**
 * Pages kept for a chat that wasn't selected, by
 * `${layoutKey}\u0000${groupId}\u0000${chatTabId}`, with what that chat
 * remembered for the group before the first of them: its tab and, for a side
 * view, whether it was open. Put back once every one of those pages went away
 * before the chat was selected (opens that failed and were discarded);
 * forgotten once the chat is selected.
 */
const keptPages = new Map<
  string,
  {
    readonly worktreeKey: string;
    readonly layoutKey: string;
    readonly groupId: string;
    readonly chatTabId: string;
    readonly browserIds: Set<string>;
    readonly previousPanelId: string | undefined;
    readonly restoreSideView: (() => void) | null;
  }
>();

const ownerReveals = new Map<
  string,
  { readonly worktreeKey: string; readonly chatTabId: string }
>();

export function isBrowserActivationPending(browserId: string): boolean {
  return (pendingActivations.get(browserId) ?? 0) > 0;
}

/** Makes the Browser panel selected by a grid intent the active session. */
/** A Browser panel the person selected, focused or moved in the grid. */
export interface BoundBrowserPanelSelection {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly browserId: string;
}

const boundBrowserSelectionListeners = new Set<
  (selection: BoundBrowserPanelSelection) => void
>();

/**
 * Subscribe to the person's Browser panel selections (the grid's own tab,
 * focus and move intents; not agent requests). Returns an unsubscribe fn.
 */
export function subscribeBoundBrowserPanelSelection(
  listener: (selection: BoundBrowserPanelSelection) => void,
): () => void {
  boundBrowserSelectionListeners.add(listener);
  return (): void => {
    boundBrowserSelectionListeners.delete(listener);
  };
}

export function activateBoundBrowserPanel(
  projectId: string,
  worktreeId: string,
  groupId: string | null,
  panelId?: string,
): void {
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (!layout) {
    return;
  }
  const group =
    groupId === null
      ? Object.values(layout.groups).find((candidate) =>
          candidate.tabs.some((tab) => tab.panelId === panelId),
        )
      : layout.groups[groupId];
  if (!group) {
    return;
  }
  const targetPanelId = panelId ?? group.activePanelId;
  const tab = group.tabs.find(
    (candidate) => candidate.panelId === targetPanelId,
  );
  const browserId =
    tab?.kind === 'browser' ? tab.instance?.browserId : undefined;
  if (browserId !== undefined && browserId.length > 0) {
    void useBrowserStore
      .getState()
      .setActiveBrowser(projectId, worktreeId, browserId);
    for (const listener of boundBrowserSelectionListeners) {
      listener({ projectId, worktreeId, browserId });
    }
  }
}

/**
 * Marks a browser id as activation-pending BEFORE its snapshot/panel is
 * published (push-event race guard). Returns a release function; releases
 * are ref-counted so overlapping requests cannot clear each other.
 */
export function registerPendingBrowserActivation(
  browserId: string,
): () => void {
  pendingActivations.set(
    browserId,
    (pendingActivations.get(browserId) ?? 0) + 1,
  );
  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    const count = pendingActivations.get(browserId) ?? 0;
    if (count <= 1) {
      pendingActivations.delete(browserId);
    } else {
      pendingActivations.set(browserId, count - 1);
    }
  };
}

/**
 * Background agent work must not make another browser the worktree's active
 * one while a handoff pins the browser the user needs (CAN-4663).
 */
function selectActiveBrowser(
  projectId: string,
  worktreeId: string,
  browserId: string,
  foreground: boolean,
): void {
  const handoff = selectBrowserHandoff(
    useBrowserStore.getState(),
    projectId,
    worktreeId,
  );
  if (!foreground && handoff !== null) {
    return;
  }
  void useBrowserStore
    .getState()
    .setActiveBrowser(projectId, worktreeId, browserId);
}

/** Layouts a mounted panel grid shows, counted by grid. */
const shownLayouts = new Map<string, number>();

/**
 * Marks `layoutKey` as shown while a panel grid renders it on screen.
 * Returns the function that unmarks it when the grid is covered or unmounts.
 */
export function registerShownPanelLayout(layoutKey: string): () => void {
  shownLayouts.set(layoutKey, (shownLayouts.get(layoutKey) ?? 0) + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const count = shownLayouts.get(layoutKey) ?? 0;
    if (count <= 1) shownLayouts.delete(layoutKey);
    else shownLayouts.set(layoutKey, count - 1);
  };
}

/** The chat that owns the tab at `location` (see `panel-chat-scope`). */
function panelChatScope(
  location: PanelInstanceLocation | null,
): string | undefined {
  if (location === null) return undefined;
  const layout = usePanelLayoutStore.getState().layouts[location.layoutKey];
  return layout?.groups[location.groupId]?.tabs.find(
    (tab) => tab.panelId === location.panelId,
  )?.chatScope;
}

/**
 * Whether the panel at `location` is on screen: its group's tab, in a layout
 * a mounted panel grid shows (the worktree, chat page, Orchestrator or shared
 * container the person is looking at), in a group that is neither collapsed
 * nor behind another group's maximize or a dialog. While Settings or another page
 * covers the main shell (Project Settings), no grid is on screen; while the docked Orchestrator
 * covers the main content, only its own grid is; while a live share does, none is.
 */
function isShownPanel(location: PanelInstanceLocation): boolean {
  if (!shownLayouts.has(location.layoutKey)) return false;
  if (
    useNavigationStore.getState().settingsOpen ||
    useSidebarPageHandoffStore.getState().coversMainShell
  ) {
    return false;
  }
  // An open live share covers every grid, the Orchestrator page's included.
  if (isMainContentCoveredByLiveShare()) return false;
  if (
    isMainContentCoveredByAppAdvisorDock() &&
    !location.layoutKey.startsWith(`${APP_ADVISOR_PROJECT_ID}/`)
  ) {
    return false;
  }
  const layout = usePanelLayoutStore.getState().layouts[location.layoutKey];
  const group = layout?.groups[location.groupId];
  const browserId = group?.tabs.find((tab) => tab.panelId === location.panelId)
    ?.instance?.browserId;
  return (
    layout !== undefined &&
    group?.activePanelId === location.panelId &&
    (browserId === undefined || !isBrowserPageCovered(browserId)) &&
    group.collapsed === undefined &&
    (layout.maximizedGroupId === null ||
      layout.maximizedGroupId === location.groupId)
  );
}

/** Whether this browser's tab is on screen (see {@link isShownPanel}). */
export function isBrowserPanelShown(
  projectId: string,
  worktreeId: string,
  browserId: string,
): boolean {
  const location = findPanelByInstanceKey(
    makeWorktreePanelKey(projectId, worktreeId),
    getPanelInstanceKey({ kind: 'browser', instance: { browserId } }),
  );
  return location !== null && isShownPanel(location);
}

/**
 * The most recently used group with tabs, none of them a chat. An empty
 * group is never used: a page that fails to open would take it with it.
 */
function pickChatFreeGroupId(layout: WorktreePanelLayout): string | null {
  for (const groupId of new Set([
    ...layout.mruGroupIds,
    ...Object.keys(layout.groups),
  ])) {
    const group = layout.groups[groupId];
    if (
      group !== undefined &&
      group.tabs.length > 0 &&
      !group.tabs.some((tab) => tab.kind === 'chat')
    )
      return groupId;
  }
  return null;
}

function activateTarget(
  target: BrowserPanelActivationTarget,
): 'unavailable' | 'activated' | 'failed' {
  if (!isInAppBrowserAvailable()) {
    return 'failed';
  }
  const { projectId, worktreeId, browserId, originChatTabId } = target;
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  // A page opened from another page belongs to the opener's chat and opens
  // beside it, never in whichever chat happens to be selected.
  const opener =
    target.openerBrowserId === undefined
      ? null
      : findPanelByInstanceKey(
          worktreeKey,
          getPanelInstanceKey({
            kind: 'browser',
            instance: { browserId: target.openerBrowserId },
          }),
        );
  // A popup takes focus only from the page on screen. One from a page out of
  // view (another chat's, or behind a chat) opens in the background.
  const shouldFocus =
    target.focus !== false && (opener === null || isShownPanel(opener));
  const preserveSelection =
    target.preserveSelection === true ||
    (!shouldFocus &&
      selectBrowserHandoff(
        useBrowserStore.getState(),
        projectId,
        worktreeId,
      ) !== null);
  const contentPlacement = target.placement === 'content-panel';
  const focusedElement =
    typeof document !== 'undefined' &&
    typeof HTMLElement !== 'undefined' &&
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const store = usePanelLayoutStore.getState();
  if (store.layouts[worktreeKey] === undefined) {
    return 'unavailable'; // Layout not available yet — caller queues.
  }

  const requestedOwner = originChatTabId ?? panelChatScope(opener);
  const origin =
    requestedOwner === undefined
      ? null
      : findPanelByInstanceKey(worktreeKey, `chat:${requestedOwner}`);
  const selectedChatTabId =
    store.layouts[worktreeKey]?.chatScope?.activeChatTabId;
  // A page a chat of this window opens (its agent's, or a link in it) while
  // another chat is selected stays in that chat, out of view, and shows when
  // that chat is selected again. It never moves to the selected chat.
  const ownerUnselected =
    opener === null &&
    origin !== null &&
    !isAuxPanelLayoutKey(origin.layoutKey) &&
    selectedChatTabId !== undefined &&
    requestedOwner !== selectedChatTabId;
  const forUnselectedChat = shouldFocus && ownerUnselected;
  /** Shows the page at `location` the next time its owning chat is selected. */
  const keepForOwnerChat = (location: PanelInstanceLocation): void => {
    target.onKeptOutOfView?.();
    if (requestedOwner === undefined) return;
    const previousPanelId =
      usePanelLayoutStore.getState().layouts[location.layoutKey]
        ?.chatScopeMemory[location.groupId]?.[requestedOwner];
    if (
      !usePanelLayoutStore
        .getState()
        .rememberTabForChat(
          location.layoutKey,
          location.groupId,
          location.panelId,
          requestedOwner,
        )
    ) {
      return;
    }
    const restoreSideView = rememberChatSideViewOpen(
      location.layoutKey,
      location.groupId,
      requestedOwner,
    );
    // The first page kept there holds what the chat remembered before.
    const keptKey = `${location.layoutKey}\u0000${location.groupId}\u0000${requestedOwner}`;
    const kept = keptPages.get(keptKey);
    if (kept === undefined) {
      keptPages.set(keptKey, {
        worktreeKey,
        layoutKey: location.layoutKey,
        groupId: location.groupId,
        chatTabId: requestedOwner,
        browserIds: new Set([browserId]),
        previousPanelId,
        restoreSideView,
      });
    } else {
      kept.browserIds.add(browserId);
    }
    if (restoreSideView !== null) return;
    // A folded group whose open state doesn't follow the chat opens when the
    // chat is selected.
    const group =
      usePanelLayoutStore.getState().layouts[location.layoutKey]?.groups[
        location.groupId
      ];
    if (group?.collapsed !== undefined) {
      ownerReveals.set(browserId, { worktreeKey, chatTabId: requestedOwner });
    }
  };

  const instanceKey = getPanelInstanceKey({
    kind: 'browser',
    instance: { browserId },
  });
  const existing = findPanelByInstanceKey(worktreeKey, instanceKey);
  if (existing !== null) {
    // Only a page that chat owns stays with it. Revealing a page the selected
    // chat owns, or no chat owns, doesn't move it.
    if (forUnselectedChat && panelChatScope(existing) === requestedOwner) {
      // Revealing it would move it to the selected chat. It still becomes
      // the active browser, which the agent's next command without a browser
      // id acts on. A request without focus (an open settling) leaves what
      // that chat remembers alone: the person may have changed it since.
      keepForOwnerChat(existing);
      selectActiveBrowser(projectId, worktreeId, browserId, false);
      return 'activated';
    }
    if (shouldFocus) {
      // Never moved: shown where it is, like an already-open pipeline run,
      // out from behind another group's maximize.
      revealPanel(existing);
    }
    selectActiveBrowser(projectId, worktreeId, browserId, shouldFocus);
    return 'activated';
  }

  // A person opening a link for a chat no window shows (an archived chat's
  // transcript) gets it in the selected chat, where they can see it. An
  // agent's page, and a page opened by another page, stays with its chat.
  // A link from a chat popped out to its own window, which can't host pages
  // and which this window can't select, opens where the person is, as a page
  // of the selected chat.
  const linkForAnotherChat =
    !forUnselectedChat &&
    shouldFocus &&
    opener === null &&
    origin !== null &&
    requestedOwner !== selectedChatTabId;
  // A page for an unselected chat goes in without showing, like background
  // work.
  const present = shouldFocus && !forUnselectedChat;
  const ownerChatTabId =
    (origin === null && shouldFocus && opener === null) || linkForAnotherChat
      ? undefined
      : requestedOwner;
  // Retain the owner even when its chat is popped out. The main layout
  // shows its content while that chat cannot be selected in this window.
  // A popup from a page of no chat belongs to no chat either.
  const chatScope =
    ownerChatTabId !== undefined
      ? { chatScope: ownerChatTabId }
      : opener !== null
        ? { chatScope: null }
        : {};
  const addTo = (layoutKey: string, groupId: string): string | null =>
    usePanelLayoutStore.getState().addTab(layoutKey, groupId, 'browser', {
      panelId: browserPanelIdFor(browserId),
      instance: { browserId },
      ...(present ? {} : { activate: false }),
      ...chatScope,
    }) ??
    usePanelLayoutStore.getState().addTab(layoutKey, groupId, 'browser', {
      instance: { browserId },
      ...(present ? {} : { activate: false }),
      ...chatScope,
    });
  // Browser pages can't be hosted in a popped-out chat's window, so they
  // stay in this one.
  const chatHere =
    origin !== null &&
    ownerChatTabId !== undefined &&
    !isAuxPanelLayoutKey(origin.layoutKey)
      ? origin
      : null;
  const placeIn = (
    layoutKey: string,
    groupId: string,
  ): PanelInstanceLocation | null => {
    const panelId = addTo(layoutKey, groupId);
    return panelId === null ? null : { layoutKey, groupId, panelId };
  };
  /** The group {@link placeInSplitRightOf} added, if it ran. */
  const createdGroup: { groupId: string | null } = { groupId: null };
  /** Places the tab in a new group right of `anchorGroupId`, keeping focus. */
  const placeInSplitRightOf = (
    layoutKey: string,
    anchorGroupId: string,
  ): PanelInstanceLocation | null => {
    const layout = usePanelLayoutStore.getState().layouts[layoutKey];
    const created = createChatSiblingGroupToRight(layoutKey, anchorGroupId, {
      activate: present,
    });
    if (layout === undefined || created === null) return null;
    createdGroup.groupId = created.groupId;
    const placed = placeIn(layoutKey, created.groupId);
    if (placed === null) {
      rollbackCreatedChatSiblingGroup(layoutKey, created);
      return null;
    }
    if (!present && layout.activeGroupId !== null) {
      usePanelLayoutStore
        .getState()
        .focusGroup(layoutKey, layout.activeGroupId);
      if (focusedElement?.isConnected)
        focusedElement.focus({ preventScroll: true });
    }
    return placed;
  };
  const placeInMinimalSidePanel = (): PanelInstanceLocation | null => {
    const extrasGroupId = ensureMinimalDestination(worktreeKey, 'browser');
    if (extrasGroupId === null) return null;
    const placed = placeIn(worktreeKey, extrasGroupId);
    if (placed !== null) removeMinimalDestinationProbe(worktreeKey, 'side');
    return placed;
  };
  const placeBesideChat = (
    chat: PanelInstanceLocation,
  ): PanelInstanceLocation | null => {
    const layout = usePanelLayoutStore.getState().layouts[chat.layoutKey];
    if (layout === undefined) return null;
    // Reuse the existing non-chat file/browser sibling before splitting.
    // Work the person isn't looking at never splits here: it tries every
    // group without chats first (`placeAwayFromChats`).
    const sideGroupId = pickReusableChatSiblingGroupId(layout, chat.groupId);
    const reused =
      sideGroupId === null ? null : placeIn(chat.layoutKey, sideGroupId);
    if (reused !== null || preserveSelection || !present) return reused;
    return placeInSplitRightOf(chat.layoutKey, chat.groupId);
  };
  /**
   * Background work never lands among the chats themselves:
   * a group that holds chat tabs shows every tab, whichever chat it belongs to.
   */
  const placeAwayFromChats = (): PanelInstanceLocation | null => {
    const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
    if (layout === undefined) return null;
    const siblingGroupId = pickReusableChatSiblingGroupId(
      layout,
      chatHere?.groupId ?? '',
    );
    if (siblingGroupId !== null) return placeIn(worktreeKey, siblingGroupId);
    // A page of a known chat opens to the right of that chat, as it always
    // has in the advanced layout, never in whichever group without chats
    // was used last: that was the bottom panel beside the terminal (Slack,
    // 2026-11-30). The split doesn't take focus or end a maximize.
    if (chatHere !== null) {
      const besideChat = placeInSplitRightOf(worktreeKey, chatHere.groupId);
      if (besideChat !== null) return besideChat;
    }
    const chatFreeGroupId = pickChatFreeGroupId(layout);
    if (chatFreeGroupId !== null) return placeIn(worktreeKey, chatFreeGroupId);
    // A background split doesn't take focus or end a maximize, so it is
    // still the place for background work when only chat groups exist.
    const anchorGroupId = chatHere?.groupId ?? layout.activeGroupId;
    return anchorGroupId === null
      ? null
      : placeInSplitRightOf(worktreeKey, anchorGroupId);
  };
  const placeInDefaultGroup = (): PanelInstanceLocation | null => {
    const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
    const groupId =
      layout === undefined
        ? null
        : contentPlacement
          ? pickContentTargetGroupId(layout)
          : layout.activeGroupId;
    return groupId === null ? null : placeIn(worktreeKey, groupId);
  };

  // A popup the person is looking at opens beside its opener, even in a
  // group that holds chats: it shows where they clicked, like the opener
  // itself, which that group's tab strip also shows in every chat. A
  // background popup never joins its opener among the chats.
  const openerGroupHoldsChats =
    opener !== null &&
    (usePanelLayoutStore
      .getState()
      .layouts[
        opener.layoutKey
      ]?.groups[opener.groupId]?.tabs.some((tab) => tab.kind === 'chat') ??
      false);
  let placed =
    opener === null || (!present && openerGroupHoldsChats)
      ? null
      : placeIn(opener.layoutKey, opener.groupId);
  if (placed === null && getWorkspaceLayoutMode(worktreeKey) === 'minimal') {
    placed = placeInMinimalSidePanel();
  }
  if (placed === null && chatHere !== null) placed = placeBesideChat(chatHere);
  if (placed === null && !present) placed = placeAwayFromChats();
  placed ??= placeInDefaultGroup();

  if (placed !== null && ownerUnselected) {
    // A group added for it would show empty in the selected chat: it stays
    // folded until its chat is selected, which opens it.
    if (
      placed.groupId === createdGroup.groupId &&
      requestedOwner !== undefined &&
      !usePanelLayoutStore
        .getState()
        .collapseGroup(placed.layoutKey, placed.groupId)
    ) {
      // Another group's maximize refuses the fold: retried once it ends.
      pendingFolds.set(`${placed.layoutKey}\u0000${placed.groupId}`, {
        layoutKey: placed.layoutKey,
        groupId: placed.groupId,
        chatTabId: requestedOwner,
      });
    }
    keepForOwnerChat(placed);
    selectActiveBrowser(projectId, worktreeId, browserId, false);
    return 'activated';
  }
  if (placed !== null) {
    if (present && contentPlacement) {
      // A new tab can land behind a maximized sibling or in a collapsed
      // group; surface it the same way a placed pipeline run is.
      revealPanel(placed);
    }
    // A popup from a page out of view doesn't become the active browser:
    // commands that name no browser keep acting on the page on screen.
    if (shouldFocus || opener === null) {
      selectActiveBrowser(projectId, worktreeId, browserId, shouldFocus);
    }
  }
  return placed !== null ? 'activated' : 'failed';
}

function handleActivation(target: BrowserPanelActivationTarget): void {
  const release = registerPendingBrowserActivation(target.browserId);
  const result = activateTarget(target);
  if (result !== 'unavailable' || target.queue === false) {
    release();
    target.complete(result === 'activated');
    return;
  }
  // Queue until the target worktree's panel layout is available; the layout
  // subscription below flushes queued requests. Pending stays registered so
  // the session cannot be reaped mid-queue.
  const worktreeKey = makeWorktreePanelKey(target.projectId, target.worktreeId);
  const queue = queuedTargets.get(worktreeKey) ?? [];
  queue.push(target);
  queuedTargets.set(worktreeKey, queue);
  releaseByTarget.set(target, release);
  const timeout = globalThis.setTimeout(() => {
    const queued = queuedTargets.get(worktreeKey);
    if (!queued?.includes(target)) {
      return;
    }
    const remaining = queued.filter((candidate) => candidate !== target);
    if (remaining.length === 0) {
      queuedTargets.delete(worktreeKey);
    } else {
      queuedTargets.set(worktreeKey, remaining);
    }
    queuedTargetTimeouts.delete(target);
    const releasePending = releaseByTarget.get(target);
    releaseByTarget.delete(target);
    releasePending?.();
    target.complete(false);
  }, QUEUED_ACTIVATION_TIMEOUT_MS);
  queuedTargetTimeouts.set(target, timeout);
}

const releaseByTarget = new Map<BrowserPanelActivationTarget, () => void>();

/**
 * Drops activation requests for `browserId` still queued for a layout (its
 * session was destroyed before the layout appeared), so they can never place
 * a tab for a session that no longer exists. Each request completes as not
 * activated.
 */
export function cancelQueuedBrowserActivation(browserId: string): void {
  for (const [worktreeKey, targets] of Array.from(queuedTargets.entries())) {
    const cancelled = targets.filter(
      (target) => target.browserId === browserId,
    );
    if (cancelled.length === 0) continue;
    const remaining = targets.filter(
      (target) => target.browserId !== browserId,
    );
    if (remaining.length === 0) {
      queuedTargets.delete(worktreeKey);
    } else {
      queuedTargets.set(worktreeKey, remaining);
    }
    for (const target of cancelled) {
      const timeout = queuedTargetTimeouts.get(target);
      if (timeout !== undefined) {
        globalThis.clearTimeout(timeout);
        queuedTargetTimeouts.delete(target);
      }
      const release = releaseByTarget.get(target);
      releaseByTarget.delete(target);
      release?.();
      target.complete(false);
    }
  }
}

function flushQueuedTargets(): void {
  if (queuedTargets.size === 0) {
    return;
  }
  const layouts = usePanelLayoutStore.getState().layouts;
  for (const [worktreeKey, targets] of Array.from(queuedTargets.entries())) {
    if (layouts[worktreeKey] === undefined) {
      continue;
    }
    queuedTargets.delete(worktreeKey);
    for (const target of targets) {
      const timeout = queuedTargetTimeouts.get(target);
      if (timeout !== undefined) {
        globalThis.clearTimeout(timeout);
        queuedTargetTimeouts.delete(target);
      }
      const release = releaseByTarget.get(target);
      releaseByTarget.delete(target);
      const result = activateTarget(target);
      release?.();
      target.complete(result === 'activated');
    }
  }
}

/**
 * Settles {@link keptPages}: pages whose chat is selected keep what the chat
 * now remembers; once every page kept in a group went away before that, the
 * chat gets back what it remembered there before them.
 */
function flushKeptPages(): void {
  if (keptPages.size === 0) return;
  for (const [key, kept] of Array.from(keptPages.entries())) {
    const store = usePanelLayoutStore.getState();
    const layout = store.layouts[kept.worktreeKey];
    if (layout === undefined) continue;
    if (layout.chatScope?.activeChatTabId === kept.chatTabId) {
      keptPages.delete(key);
      continue;
    }
    let newestRemaining: PanelInstanceLocation | null = null;
    for (const browserId of Array.from(kept.browserIds)) {
      const location = findPanelByInstanceKey(
        kept.worktreeKey,
        getPanelInstanceKey({ kind: 'browser', instance: { browserId } }),
      );
      if (location === null) kept.browserIds.delete(browserId);
      else newestRemaining = location;
    }
    if (newestRemaining !== null) {
      // A page that went away may have been the tab the chat remembers
      // there: the newest kept page that remains shows instead.
      const remembered = layout.chatScopeMemory[kept.groupId]?.[kept.chatTabId];
      const stillThere =
        remembered !== undefined &&
        (layout.groups[kept.groupId]?.tabs.some(
          (tab) => tab.panelId === remembered,
        ) ??
          false);
      if (!stillThere) {
        store.rememberTabForChat(
          newestRemaining.layoutKey,
          newestRemaining.groupId,
          newestRemaining.panelId,
          kept.chatTabId,
        );
      }
      continue;
    }
    keptPages.delete(key);
    kept.restoreSideView?.();
    if (kept.previousPanelId !== undefined) {
      store.rememberTabForChat(
        kept.layoutKey,
        kept.groupId,
        kept.previousPanelId,
        kept.chatTabId,
      );
    }
  }
}

/** Opens the folded groups of pages kept for a chat that is now selected. */
function flushOwnerReveals(): void {
  if (ownerReveals.size === 0) return;
  for (const [browserId, { worktreeKey, chatTabId }] of Array.from(
    ownerReveals.entries(),
  )) {
    const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
    if (layout === undefined) continue;
    const location = findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'browser', instance: { browserId } }),
    );
    if (location === null) {
      ownerReveals.delete(browserId);
      continue;
    }
    if (layout.chatScope?.activeChatTabId !== chatTabId) continue;
    // Opening it while another group is maximized would end the maximize.
    if (
      layout.maximizedGroupId !== null &&
      layout.maximizedGroupId !== location.groupId
    ) {
      continue;
    }
    ownerReveals.delete(browserId);
    // The chat the person selected keeps focus.
    usePanelLayoutStore
      .getState()
      .ensureGroupExpanded(location.layoutKey, location.groupId, {
        focus: false,
      });
  }
}

/** Folds the groups {@link pendingFolds} holds once nothing refuses it. */
function flushPendingFolds(): void {
  if (pendingFolds.size === 0) return;
  for (const [key, { layoutKey, groupId, chatTabId }] of Array.from(
    pendingFolds.entries(),
  )) {
    const layout = usePanelLayoutStore.getState().layouts[layoutKey];
    const group = layout?.groups[groupId];
    const selectedChatTabId = layout?.chatScope?.activeChatTabId;
    if (
      layout === undefined ||
      group === undefined ||
      group.collapsed !== undefined ||
      selectedChatTabId === undefined ||
      selectedChatTabId === chatTabId ||
      group.tabs.some((tab) => !isTabScopedOut(tab, layout.chatScope))
    ) {
      pendingFolds.delete(key);
      continue;
    }
    if (layout.maximizedGroupId !== null) continue;
    pendingFolds.delete(key);
    usePanelLayoutStore.getState().collapseGroup(layoutKey, groupId);
  }
}

/** Install the activation subscription once (idempotent). */
export function initBrowserPanelActivation(): void {
  if (installed) {
    return;
  }
  installed = true;

  unsubscribeActivation = subscribeBrowserPanelActivation(handleActivation);

  let previousLayouts = usePanelLayoutStore.getState().layouts;
  unsubscribeLayouts = usePanelLayoutStore.subscribe((state) => {
    if (state.layouts !== previousLayouts) {
      previousLayouts = state.layouts;
      flushQueuedTargets();
      flushKeptPages();
      flushOwnerReveals();
      flushPendingFolds();
    }
  });
}

/** Test-only: tears down subscriptions and clears all module state. */
export function resetBrowserPanelActivationForTests(): void {
  unsubscribeActivation?.();
  unsubscribeLayouts?.();
  unsubscribeActivation = null;
  unsubscribeLayouts = null;
  installed = false;
  pendingActivations.clear();
  keptPages.clear();
  ownerReveals.clear();
  pendingFolds.clear();
  shownLayouts.clear();
  queuedTargets.clear();
  releaseByTarget.clear();
  for (const timeout of Array.from(queuedTargetTimeouts.values())) {
    globalThis.clearTimeout(timeout);
  }
  queuedTargetTimeouts.clear();
}
