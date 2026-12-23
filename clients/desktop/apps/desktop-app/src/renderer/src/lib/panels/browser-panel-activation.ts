/**
 * Browser-panel activation bridge — routes `requestBrowserPanel(...)`
 * requests (dev-server `Open`, App Advisor browser actions, `open-requested`
 * push events) into the panel grid. Browser panels are repeatable and each
 * binds exactly one session, so every request targets an EXACT browser id:
 *
 * - an already-bound panel for that id anywhere in the worktree's layout
 *   family is selected and focused for user requests, or left in place for
 *   background agent requests;
 * - new browser tabs use the opener or origin chat for placement only.
 *   Background pages prefer a group without chat tabs.
 *   A `'content-panel'` request (a script's dev-server `Open`) instead lands where a pipeline run
 *   opened from the Activity list does: the most recently used chat group,
 *   never the group of the control that was clicked, and the panel is then
 *   revealed like any content panel;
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
  makeWorktreePanelKey,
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

export function isBrowserActivationPending(browserId: string): boolean {
  return (pendingActivations.get(browserId) ?? 0) > 0;
}

/** A grid gesture that explicitly names a Browser tab. */
export interface BoundBrowserPanelSelection {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly browserId: string;
  readonly instance: Readonly<Record<string, string>>;
}

const boundBrowserSelectionListeners = new Set<
  (selection: BoundBrowserPanelSelection) => void
>();

/**
 * Subscribe to the person's Browser panel selections (the grid's own tab,
 * expand-to-tab and move intents). Returns an unsubscribe fn.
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
  if (browserId !== undefined && browserId.length > 0 && tab?.instance) {
    // A close button on a sibling can focus the group. Only an intent
    // naming the browser tab itself counts for Live Share.
    void useBrowserStore
      .getState()
      .setActiveBrowser(projectId, worktreeId, browserId);
    if (panelId !== undefined) {
      for (const listener of boundBrowserSelectionListeners) {
        listener({ projectId, worktreeId, browserId, instance: tab.instance });
      }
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
const shownLayoutListeners = new Set<(layoutKey: string) => void>();

/** A grid can leave the screen without changing its saved tab selection. */
export function subscribeShownPanelLayouts(
  listener: (layoutKey: string) => void,
): () => void {
  shownLayoutListeners.add(listener);
  return () => {
    shownLayoutListeners.delete(listener);
  };
}

/**
 * Marks `layoutKey` as shown while a panel grid renders it on screen.
 * Returns the function that unmarks it when the grid is covered or unmounts.
 */
export function registerShownPanelLayout(layoutKey: string): () => void {
  const previous = shownLayouts.get(layoutKey) ?? 0;
  shownLayouts.set(layoutKey, previous + 1);
  if (previous === 0)
    for (const listener of shownLayoutListeners) listener(layoutKey);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const count = shownLayouts.get(layoutKey) ?? 0;
    if (count <= 1) {
      shownLayouts.delete(layoutKey);
      for (const listener of shownLayoutListeners) listener(layoutKey);
    } else shownLayouts.set(layoutKey, count - 1);
  };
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
  // Open a popup beside its opener when possible.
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
  // view opens in the background.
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

  const instanceKey = getPanelInstanceKey({
    kind: 'browser',
    instance: { browserId },
  });
  const existing = findPanelByInstanceKey(worktreeKey, instanceKey);
  if (existing !== null) {
    if (shouldFocus) {
      // Never moved: shown where it is, like an already-open pipeline run,
      // out from behind another group's maximize.
      revealPanel(existing);
    }
    selectActiveBrowser(projectId, worktreeId, browserId, shouldFocus);
    return 'activated';
  }

  const origin =
    originChatTabId === undefined
      ? null
      : findPanelByInstanceKey(worktreeKey, `chat:${originChatTabId}`);
  const addTo = (layoutKey: string, groupId: string): string | null =>
    usePanelLayoutStore.getState().addTab(layoutKey, groupId, 'browser', {
      panelId: browserPanelIdFor(browserId),
      instance: { browserId },
      ...(shouldFocus ? {} : { activate: false }),
    }) ??
    usePanelLayoutStore.getState().addTab(layoutKey, groupId, 'browser', {
      instance: { browserId },
      ...(shouldFocus ? {} : { activate: false }),
    });
  // Browser pages can't be hosted in a popped-out chat's window, so they
  // stay in this one.
  const chatHere =
    origin !== null && !isAuxPanelLayoutKey(origin.layoutKey) ? origin : null;
  const placeIn = (
    layoutKey: string,
    groupId: string,
  ): PanelInstanceLocation | null => {
    const panelId = addTo(layoutKey, groupId);
    return panelId === null ? null : { layoutKey, groupId, panelId };
  };
  /** Places the tab in a new group right of `anchorGroupId`, keeping focus. */
  const placeInSplitRightOf = (
    layoutKey: string,
    anchorGroupId: string,
  ): PanelInstanceLocation | null => {
    const layout = usePanelLayoutStore.getState().layouts[layoutKey];
    const created = createChatSiblingGroupToRight(layoutKey, anchorGroupId, {
      activate: shouldFocus,
    });
    if (layout === undefined || created === null) return null;
    const placed = placeIn(layoutKey, created.groupId);
    if (placed === null) {
      rollbackCreatedChatSiblingGroup(layoutKey, created);
      return null;
    }
    if (!shouldFocus && layout.activeGroupId !== null) {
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
    if (reused !== null || preserveSelection || !shouldFocus) return reused;
    return placeInSplitRightOf(chat.layoutKey, chat.groupId);
  };
  /**
   * Background work never lands among the chats themselves:
   * keep the chat strip available for conversations.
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
    const anchorGroupId =
      chatHere?.groupId ??
      (opener?.layoutKey === worktreeKey
        ? opener.groupId
        : layout.activeGroupId);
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

  // Keep foreground popups beside their opener and background popups
  // out of the chat strip.
  const openerGroupHoldsChats =
    opener !== null &&
    (usePanelLayoutStore
      .getState()
      .layouts[
        opener.layoutKey
      ]?.groups[opener.groupId]?.tabs.some((tab) => tab.kind === 'chat') ??
      false);
  let placed =
    opener === null || (!shouldFocus && openerGroupHoldsChats)
      ? null
      : placeIn(opener.layoutKey, opener.groupId);
  if (placed === null && getWorkspaceLayoutMode(worktreeKey) === 'minimal') {
    placed = placeInMinimalSidePanel();
  }
  if (placed === null && chatHere !== null) placed = placeBesideChat(chatHere);
  if (placed === null && !shouldFocus) placed = placeAwayFromChats();
  placed ??= placeInDefaultGroup();

  if (placed !== null) {
    if (shouldFocus && contentPlacement) {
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
  shownLayouts.clear();
  queuedTargets.clear();
  releaseByTarget.clear();
  for (const timeout of Array.from(queuedTargetTimeouts.values())) {
    globalThis.clearTimeout(timeout);
  }
  queuedTargetTimeouts.clear();
}
