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

const pendingActivations = new Map<string, number>();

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

export interface BoundBrowserPanelSelection {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly browserId: string;
  readonly instance: Readonly<Record<string, string>>;
}

const boundBrowserSelectionListeners = new Set<
  (selection: BoundBrowserPanelSelection) => void
>();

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

const shownLayouts = new Map<string, number>();
const shownLayoutListeners = new Set<(layoutKey: string) => void>();

export function subscribeShownPanelLayouts(
  listener: (layoutKey: string) => void,
): () => void {
  shownLayoutListeners.add(listener);
  return () => {
    shownLayoutListeners.delete(listener);
  };
}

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

function isShownPanel(location: PanelInstanceLocation): boolean {
  if (!shownLayouts.has(location.layoutKey)) return false;
  if (
    useNavigationStore.getState().settingsOpen ||
    useSidebarPageHandoffStore.getState().coversMainShell
  ) {
    return false;
  }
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
    return 'unavailable';
  }

  const instanceKey = getPanelInstanceKey({
    kind: 'browser',
    instance: { browserId },
  });
  const existing = findPanelByInstanceKey(worktreeKey, instanceKey);
  if (existing !== null) {
    if (shouldFocus) {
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
  const chatHere =
    origin !== null && !isAuxPanelLayoutKey(origin.layoutKey) ? origin : null;
  const placeIn = (
    layoutKey: string,
    groupId: string,
  ): PanelInstanceLocation | null => {
    const panelId = addTo(layoutKey, groupId);
    return panelId === null ? null : { layoutKey, groupId, panelId };
  };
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
    const sideGroupId = pickReusableChatSiblingGroupId(layout, chat.groupId);
    const reused =
      sideGroupId === null ? null : placeIn(chat.layoutKey, sideGroupId);
    if (reused !== null || preserveSelection || !shouldFocus) return reused;
    return placeInSplitRightOf(chat.layoutKey, chat.groupId);
  };
  const placeAwayFromChats = (): PanelInstanceLocation | null => {
    const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
    if (layout === undefined) return null;
    const siblingGroupId = pickReusableChatSiblingGroupId(
      layout,
      chatHere?.groupId ?? '',
    );
    if (siblingGroupId !== null) return placeIn(worktreeKey, siblingGroupId);
    if (chatHere !== null) {
      const besideChat = placeInSplitRightOf(worktreeKey, chatHere.groupId);
      if (besideChat !== null) return besideChat;
    }
    const chatFreeGroupId = pickChatFreeGroupId(layout);
    if (chatFreeGroupId !== null) return placeIn(worktreeKey, chatFreeGroupId);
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

  const openerGroupHoldsChats =
    opener !== null &&
    (usePanelLayoutStore
      .getState()
      .layouts[opener.layoutKey]?.groups[opener.groupId]?.tabs.some(
        (tab) => tab.kind === 'chat',
      ) ??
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
      revealPanel(placed);
    }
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
