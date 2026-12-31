import { checkArchiveSchedules } from '@/lib/archive-schedule-warning';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import { awaitingFirstDesktopChatList } from '@/stores/chat/slices/revisioned';
import { onlyStreamedChatContentChanged } from '@/stores/chat/streamed-content-change';
import { isPristineChatTab } from '@/stores/chat/tab-utils';
import { useChatStore, type ChatTab } from '@/stores/chatStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import {
  forgetClosedLayoutChoice,
  getLayoutChoice,
  hasAttentionLandingPanelTarget,
  hasPendingAttentionLanding,
  takeAttentionLandingPanelTarget,
} from '@/stores/chat/attention-landing-intent';
import {
  getChatTabCloseBlocker,
  notifyCloseBlocked,
  type ChatCloseBlocker,
} from '@/stores/chat/close-guard';
import { setPanelTabCloseGuard } from '@canopy/ui-app/panel-layout-store';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
  type PanelTabDescriptor,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import {
  chatTabToPanelSeed,
  type ChatTabPanelSeed,
} from './chat-panel-binding';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import { collapseHiddenWorkGroup } from './bot-work-panel';
import { DEFAULT_CHAT_GROUP_ID } from './panel-group-ids';
import {
  ensureMinimalDestination,
  removeMinimalDestinationProbe,
} from './minimal-layout';
import {
  createChatSiblingGroupToRight,
  pickContentTargetGroupId,
  pickReusableChatSiblingGroupId,
  resolveChatPanelAnchor,
  rollbackCreatedChatSiblingGroup,
  type ChatPanelAnchor,
  type CreatedChatSiblingGroup,
} from './sibling-panel-placement';
import { filePanelPlacementPolicyForWorktreeKey } from './panel-surface';
import { ensureWorktreePanelLayout } from './persistence-bridge';
import {
  findAuxWindowForLayout,
  findPanelLocation,
  focusAuxWindowForLayout,
  revealPanel,
} from './panel-reveal';
import { schedulePanelGroupFocus } from './panel-focus';
import { subscribeFilePanelOpen } from './file-panel-open-intent';

let syncing = false;
let pendingSweep = false;
let lastSweepSettled = false;
let installed = false;
let unsubscribeChat: (() => void) | null = null;
let unsubscribePanels: (() => void) | null = null;
let lastFamilyBindings = new Map<string, Map<string, string>>();
const lastChatActiveTabId = new Map<string, string | null>();
const lastActiveChatKindTabId = new Map<string, string>();
const pendingFileOpenIntents = new Map<string, string>();
let unsubscribeFileOpen: (() => void) | null = null;
const lastPanelActiveTabId = new Map<string, string | null>();
const lastActivePanelId = new Map<string, string | null>();
let lastHiddenChatTabIds = new Set<string>();
type FilePanelPlacementHint =
  | {
      readonly kind: 'beside-chat';
      readonly originChatTabId: string;
      readonly activate?: boolean;
    }
  | { readonly kind: 'file-sibling'; readonly originFileTabId: string };

const pendingFilePanelPlacements = new Map<string, FilePanelPlacementHint>();

const REPLACEMENT_CLOSE_SUPPRESSION_MS = 10_000;
const chatTabsAwaitingReplacementClose = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

function splitWorktreeKey(worktreeKey: string): {
  projectId: string;
  worktreeId: string;
} {
  const separator = worktreeKey.indexOf('/');
  return {
    projectId: worktreeKey.slice(0, separator),
    worktreeId: worktreeKey.slice(separator + 1),
  };
}

function boundChatTabId(
  tab: Pick<PanelTabDescriptor, 'kind' | 'instance'>,
): string | null {
  if (tab.kind === 'chat') {
    return tab.instance?.chatTabId ?? null;
  }
  if (tab.kind === 'file-diff') {
    return tab.instance?.fileTabId ?? null;
  }
  return null;
}

function familyLayoutKeys(
  layouts: Record<string, WorktreePanelLayout>,
  worktreeKey: string,
): string[] {
  return Object.keys(layouts).filter(
    (key) =>
      key === worktreeKey || getAuxPanelLayoutOwnerKey(key) === worktreeKey,
  );
}

function collectBindingsByOwner(
  layouts: Record<string, WorktreePanelLayout>,
): Map<string, Map<string, string>> {
  const byOwner = new Map<string, Map<string, string>>();
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
    let bindings = byOwner.get(ownerKey);
    if (!bindings) {
      bindings = new Map<string, string>();
      byOwner.set(ownerKey, bindings);
    }
    for (const group of Object.values(layout.groups)) {
      for (const tab of group.tabs) {
        const bound = boundChatTabId(tab);
        if (bound !== null) {
          bindings.set(getPanelInstanceKey(tab), bound);
        }
      }
    }
  }
  return byOwner;
}

function chatCloseBlocker(
  tab: ChatTab,
  ownerKey: string,
): ChatCloseBlocker | null {
  const { projectId, worktreeId } = splitWorktreeKey(ownerKey);
  return getChatTabCloseBlocker(tab, projectId, worktreeId);
}

function isUncloseableActiveChat(tab: ChatTab, ownerKey: string): boolean {
  return chatCloseBlocker(tab, ownerKey) !== null;
}

export function unplacedChatStarter(worktreeKey: string): ChatTab | undefined {
  const state = useChatStore.getState();
  const tabs = state.worktreeChats[worktreeKey]?.tabs;
  if (tabs?.length !== 1) return undefined;
  const tab = tabs[0];
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (
    !layout ||
    layout.groups[DEFAULT_CHAT_GROUP_ID] ||
    getWorkspaceLayoutMode(worktreeKey) !== 'advanced' ||
    !isPristineChatTab(tab, state) ||
    tab.customTitle ||
    isUncloseableActiveChat(tab, worktreeKey) ||
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey(chatTabToPanelSeed(tab)),
    ) !== null
  )
    return undefined;
  return tab;
}

function panelChatCloseBlocker(
  layoutKey: string,
  panelTab: Pick<PanelTabModel, 'kind' | 'instance'>,
): ChatCloseBlocker | null {
  if (panelTab.kind !== 'chat') return null;
  const chatTabId = panelTab.instance?.chatTabId;
  if (!chatTabId) return null;
  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  const chatTab = useChatStore
    .getState()
    .worktreeChats[ownerKey]?.tabs.find(
      (candidate) => candidate.id === chatTabId,
    );
  return chatTab ? chatCloseBlocker(chatTab, ownerKey) : null;
}

function refuseBusyChatPanelClose(
  layoutKey: string,
  groupId: string,
  panelId: string,
): boolean {
  const panelTab = usePanelLayoutStore
    .getState()
    .layouts[layoutKey]?.groups[groupId]?.tabs.find(
      (candidate) => candidate.panelId === panelId,
    );
  if (!panelTab) return false;
  const blocker = panelChatCloseBlocker(layoutKey, panelTab);
  notifyCloseBlocked([blocker]);
  return blocker !== null;
}

function releaseReplacementCloseSuppression(chatTabId: string): void {
  const timeout = chatTabsAwaitingReplacementClose.get(chatTabId);
  if (timeout !== undefined) {
    clearTimeout(timeout);
    chatTabsAwaitingReplacementClose.delete(chatTabId);
  }
}

function suppressReplacementClose(chatTabId: string): void {
  releaseReplacementCloseSuppression(chatTabId);
  const timeout = setTimeout(() => {
    chatTabsAwaitingReplacementClose.delete(chatTabId);
    scheduleSweep();
  }, REPLACEMENT_CLOSE_SUPPRESSION_MS);
  chatTabsAwaitingReplacementClose.set(chatTabId, timeout);
}

function suppressClosingChatPanels(
  layoutKey: string,
  groupId: string,
  panelIds: readonly string[],
): void {
  const layout = usePanelLayoutStore.getState().layouts[layoutKey];
  const group = layout?.groups[groupId];
  if (!group) return;

  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  const ownerTabs = useChatStore.getState().worktreeChats[ownerKey]?.tabs ?? [];
  const targets = new Set(panelIds);
  for (const panelTab of group.tabs) {
    if (panelTab.kind !== 'chat' || !targets.has(panelTab.panelId)) continue;
    const chatTabId = panelTab.instance?.chatTabId;
    if (!chatTabId) continue;
    const chatTab = ownerTabs.find((candidate) => candidate.id === chatTabId);
    if (chatTab && !isUncloseableActiveChat(chatTab, ownerKey)) {
      suppressReplacementClose(chatTabId);
    }
  }
}

export function canBatchClosePanelTab(
  tab: Pick<PanelTabModel, 'kind' | 'instance'>,
): boolean {
  if (tab.kind !== 'file-diff') return true;
  const fileTabId = tab.instance?.fileTabId;
  return !fileTabId || !desktopFileSessionController.isDirty(fileTabId);
}

function filterCloseablePanelIds(
  layoutKey: string,
  groupId: string,
  panelIds: readonly string[],
): string[] {
  const layout = usePanelLayoutStore.getState().layouts[layoutKey];
  const group = layout?.groups[groupId];
  if (!group) return [...panelIds];

  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  const ownerTabs = useChatStore.getState().worktreeChats[ownerKey]?.tabs ?? [];
  const targets = new Set(panelIds);
  const protectedPanelIds = new Set<string>();
  const targetBlockers: ChatCloseBlocker[] = [];
  for (const panelTab of group.tabs) {
    if (panelTab.kind === 'file-diff') {
      if (!canBatchClosePanelTab(panelTab)) {
        protectedPanelIds.add(panelTab.panelId);
      }
      continue;
    }
    if (panelTab.kind !== 'chat') continue;
    const chatTabId = panelTab.instance?.chatTabId;
    if (!chatTabId) continue;
    const chatTab = ownerTabs.find((candidate) => candidate.id === chatTabId);
    const blocker = chatTab ? chatCloseBlocker(chatTab, ownerKey) : null;
    if (blocker !== null) {
      protectedPanelIds.add(panelTab.panelId);
      if (targets.has(panelTab.panelId)) targetBlockers.push(blocker);
    }
  }
  notifyCloseBlocked(targetBlockers);

  return panelIds.filter((panelId) => !protectedPanelIds.has(panelId));
}

function preserveGroupForLastChatClose(
  layoutKey: string,
  groupId: string,
  panelIds: readonly string[],
): boolean {
  const panelState = usePanelLayoutStore.getState();
  const layout = panelState.layouts[layoutKey];
  const group = layout?.groups[groupId];
  if (!layout || !group) return true;

  const targets = new Set(panelIds);
  if (
    targets.size === 0 ||
    group.tabs.some((tab) => !targets.has(tab.panelId))
  ) {
    return true;
  }

  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  const closingChats: PanelTabDescriptor[] = [];
  for (const familyKey of familyLayoutKeys(panelState.layouts, ownerKey)) {
    const familyLayout = panelState.layouts[familyKey];
    if (!familyLayout) continue;
    for (const familyGroup of Object.values(familyLayout.groups)) {
      for (const tab of familyGroup.tabs) {
        if (tab.kind !== 'chat') continue;
        if (familyKey === layoutKey && targets.has(tab.panelId)) {
          closingChats.push(tab);
        } else {
          return true;
        }
      }
    }
  }

  if (closingChats.length === 0) return true;
  const closingChatTabIds = closingChats.flatMap((tab) =>
    tab.instance?.chatTabId ? [tab.instance.chatTabId] : [],
  );
  if (closingChatTabIds.length !== closingChats.length) return true;

  const separator = ownerKey.indexOf('/');
  if (separator === -1) return false;
  const projectId = ownerKey.slice(0, separator);
  const worktreeId = ownerKey.slice(separator + 1);
  const ownerTabs = useChatStore.getState().worktreeChats[ownerKey]?.tabs ?? [];
  const closingChatTabs = closingChatTabIds.flatMap((chatTabId) => {
    const tab = ownerTabs.find((candidate) => candidate.id === chatTabId);
    return tab ? [tab] : [];
  });
  if (closingChatTabs.length !== closingChatTabIds.length) return true;

  if (closingChatTabs.some((tab) => isUncloseableActiveChat(tab, ownerKey))) {
    return false;
  }

  const tabsBefore = new Set(ownerTabs.map((tab) => tab.id));

  useChatStore
    .getState()
    .createTab({ projectId, worktreeId, automaticReplacement: true });
  const createdTab = (
    useChatStore.getState().worktreeChats[ownerKey]?.tabs ?? []
  ).find((tab) => tab.kind !== 'file' && !tabsBefore.has(tab.id));
  if (!createdTab) return false;

  const seed = chatTabToPanelSeed(createdTab);
  const replacementTarget = closingChats[0];
  const replaced = usePanelLayoutStore
    .getState()
    .replaceTab(layoutKey, groupId, replacementTarget.panelId, seed);
  if (!replaced) {
    useChatStore.getState().closeTab(createdTab.id, { projectId, worktreeId });
    return false;
  }
  for (const closingChatTabId of closingChatTabIds) {
    suppressReplacementClose(closingChatTabId);
  }
  return true;
}

function startBoundFileTabClose(
  layoutKey: string,
  groupId: string,
  panelId: string,
): boolean {
  const panelTab = usePanelLayoutStore
    .getState()
    .layouts[layoutKey]?.groups[groupId]?.tabs.find(
      (candidate) => candidate.panelId === panelId,
    );
  if (panelTab?.kind !== 'file-diff') return true;

  const fileTabId = panelTab.instance?.fileTabId;
  if (!fileTabId) return true;
  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  const separator = ownerKey.indexOf('/');
  if (separator === -1) return false;
  const projectId = ownerKey.slice(0, separator);
  const worktreeId = ownerKey.slice(separator + 1);
  const chat = useChatStore.getState();
  const backingTab = chat.worktreeChats[ownerKey]?.tabs.find(
    (candidate) => candidate.id === fileTabId,
  );
  if (!backingTab) return true;

  chat.closeTab(fileTabId, { projectId, worktreeId });

  const after = useChatStore.getState();
  const stillExists = after.worktreeChats[ownerKey]?.tabs.some(
    (candidate) => candidate.id === fileTabId,
  );
  const closePending = after.closingChatTabs[ownerKey]?.has(fileTabId) === true;
  return !stillExists || closePending;
}

function checkPanelArchiveSchedules(
  layoutKey: string,
  groupId: string,
  panelIds: readonly string[],
  onConfirm: () => void,
): boolean {
  const group =
    usePanelLayoutStore.getState().layouts[layoutKey]?.groups[groupId];
  if (!group) return false;
  const target = splitWorktreeKey(
    getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey,
  );
  const chatIds = group.tabs.flatMap((tab) =>
    tab.kind === 'chat' &&
    panelIds.includes(tab.panelId) &&
    tab.instance?.chatTabId
      ? [tab.instance.chatTabId]
      : [],
  );
  const auxWindow = Object.values(
    usePanelWindowsStore.getState().auxWindows,
  ).find((record) => record.layoutKey === layoutKey);
  return (
    chatIds.length > 0 &&
    checkArchiveSchedules(
      { ...target, chatIds },
      onConfirm,
      'archive',
      auxWindow?.childWindow.document,
    )
  );
}

export function closePanelTab(
  layoutKey: string,
  groupId: string,
  panelId: string,
  scheduleChecked = false,
): void {
  if (refuseBusyChatPanelClose(layoutKey, groupId, panelId)) return;
  if (
    !scheduleChecked &&
    checkPanelArchiveSchedules(layoutKey, groupId, [panelId], () =>
      closePanelTab(layoutKey, groupId, panelId, true),
    )
  )
    return;
  if (!startBoundFileTabClose(layoutKey, groupId, panelId)) return;
  if (!preserveGroupForLastChatClose(layoutKey, groupId, [panelId])) return;
  suppressClosingChatPanels(layoutKey, groupId, [panelId]);
  usePanelLayoutStore.getState().closeTab(layoutKey, groupId, panelId);
  collapseHiddenWorkGroup(layoutKey, groupId);
}

export function closePanelTabs(
  layoutKey: string,
  groupId: string,
  panelIds: string[],
  scheduleChecked = false,
): void {
  const closeablePanelIds = filterCloseablePanelIds(
    layoutKey,
    groupId,
    panelIds,
  );
  if (
    !scheduleChecked &&
    checkPanelArchiveSchedules(layoutKey, groupId, closeablePanelIds, () =>
      closePanelTabs(layoutKey, groupId, closeablePanelIds, true),
    )
  )
    return;
  if (!preserveGroupForLastChatClose(layoutKey, groupId, closeablePanelIds)) {
    return;
  }
  suppressClosingChatPanels(layoutKey, groupId, closeablePanelIds);
  usePanelLayoutStore
    .getState()
    .closeTabs(layoutKey, groupId, closeablePanelIds);
  collapseHiddenWorkGroup(layoutKey, groupId);
}

export function closePanelGroup(
  layoutKey: string,
  groupId: string,
  checkedPanelIds?: readonly string[],
): void {
  const group =
    usePanelLayoutStore.getState().layouts[layoutKey]?.groups[groupId];
  if (!group) return;
  const panelIds = group.tabs.map((tab) => tab.panelId);
  const checked =
    checkedPanelIds === undefined
      ? undefined
      : panelIds.filter((panelId) => checkedPanelIds.includes(panelId));
  const blockers = group.tabs.map((tab) =>
    panelChatCloseBlocker(layoutKey, tab),
  );
  if (blockers.every((blocker) => blocker === null)) {
    if (checked === undefined) {
      if (
        checkPanelArchiveSchedules(layoutKey, groupId, panelIds, () =>
          closePanelGroup(layoutKey, groupId, panelIds),
        )
      )
        return;
    } else if (checked.length < panelIds.length) {
      closePanelTabs(layoutKey, groupId, checked, true);
      return;
    }
    usePanelLayoutStore.getState().closeGroup(layoutKey, groupId);
    return;
  }
  if (checked === undefined) closePanelTabs(layoutKey, groupId, panelIds);
  else closePanelTabs(layoutKey, groupId, checked, true);
}

function installPanelTabCloseGuard(): void {
  setPanelTabCloseGuard(
    (layoutKey, tab) => panelChatCloseBlocker(layoutKey, tab) !== null,
  );
}

function replaceOrphanedFinalChatPanel(
  worktreeKey: string,
  chatTabs: readonly ChatTab[],
): void {
  const chatTabIds = new Set(chatTabs.map((tab) => tab.id));
  const unboundChats = chatTabs.filter(
    (tab) =>
      tab.kind !== 'file' &&
      findPanelByInstanceKey(
        worktreeKey,
        getPanelInstanceKey(chatTabToPanelSeed(tab)),
      ) === null,
  );
  if (unboundChats.length !== 1) return;

  const layouts = usePanelLayoutStore.getState().layouts;
  let orphan:
    | { layoutKey: string; groupId: string; tab: PanelTabDescriptor }
    | undefined;
  for (const layoutKey of familyLayoutKeys(layouts, worktreeKey)) {
    const layout = layouts[layoutKey];
    if (!layout) continue;
    for (const [groupId, group] of Object.entries(layout.groups)) {
      for (const tab of group.tabs) {
        if (tab.kind !== 'chat') continue;
        if (orphan !== undefined) return;
        if (
          group.tabs.length !== 1 ||
          !tab.instance?.chatTabId ||
          chatTabIds.has(tab.instance.chatTabId)
        ) {
          return;
        }
        orphan = { layoutKey, groupId, tab };
      }
    }
  }
  if (!orphan) return;

  usePanelLayoutStore
    .getState()
    .replaceTab(
      orphan.layoutKey,
      orphan.groupId,
      orphan.tab.panelId,
      chatTabToPanelSeed(unboundChats[0]),
    );
}

function placementGroupId(
  worktreeKey: string,
  preferredGroupId: string,
): string | null {
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (layout === undefined) {
    return null;
  }
  return layout.groups[preferredGroupId] !== undefined
    ? preferredGroupId
    : null;
}

function collectHiddenChatTabIds(
  layouts: Record<string, WorktreePanelLayout>,
): Set<string> {
  const hidden = new Set<string>();
  for (const layout of Object.values(layouts)) {
    for (const group of Object.values(layout.groups)) {
      if (group.collapsed === undefined) {
        continue;
      }
      for (const tab of group.tabs) {
        const bound = boundChatTabId(tab);
        if (bound !== null) {
          hidden.add(bound);
        }
      }
    }
  }
  return hidden;
}

function materializeFilePanelAsSibling(
  worktreeKey: string,
  seed: ChatTabPanelSeed,
  originFileTabId: string,
  activate: boolean,
): string | null {
  const origin = findPanelByInstanceKey(
    worktreeKey,
    `file-diff:${originFileTabId}`,
  );
  if (origin === null) {
    return null;
  }
  const store = usePanelLayoutStore.getState();
  const panelId =
    store.addTab(origin.layoutKey, origin.groupId, seed.kind, {
      panelId: seed.panelId,
      title: seed.title,
      instance: seed.instance,
      ...(activate ? {} : { activate: false }),
    }) ??
    store.addTab(origin.layoutKey, origin.groupId, seed.kind, {
      title: seed.title,
      instance: seed.instance,
      ...(activate ? {} : { activate: false }),
    });
  if (panelId === null) {
    return null;
  }
  const group =
    usePanelLayoutStore.getState().layouts[origin.layoutKey]?.groups[
      origin.groupId
    ];
  const originIndex =
    group?.tabs.findIndex((tab) => tab.panelId === origin.panelId) ?? -1;
  if (originIndex !== -1) {
    store.reorderTab(
      origin.layoutKey,
      origin.groupId,
      panelId,
      originIndex + 1,
    );
  }
  return panelId;
}

function materializeFilePanelFromPlacement(
  worktreeKey: string,
  seed: ChatTabPanelSeed,
  activate: boolean,
): string | null {
  const fileTabId = seed.instance.fileTabId;
  if (!fileTabId) {
    return null;
  }
  const placement = pendingFilePanelPlacements.get(fileTabId);
  if (!placement) {
    return null;
  }
  if (placement.kind === 'file-sibling') {
    return materializeFilePanelAsSibling(
      worktreeKey,
      seed,
      placement.originFileTabId,
      activate,
    );
  }

  return materializeContentBesideChat(
    worktreeKey,
    seed,
    placement.originChatTabId,
    activate,
  );
}

function materializeContentBesideChat(
  worktreeKey: string,
  seed: ChatTabPanelSeed,
  originChatTabId: string,
  activate: boolean,
): string | null {
  const origin = findPanelByInstanceKey(worktreeKey, `chat:${originChatTabId}`);
  if (origin === null) {
    return null;
  }

  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[origin.layoutKey];
  if (!layout) {
    return null;
  }

  const existingSideGroupId = pickReusableChatSiblingGroupId(
    layout,
    origin.groupId,
  );
  if (existingSideGroupId !== null) {
    return store.addTab(origin.layoutKey, existingSideGroupId, seed.kind, {
      panelId: seed.panelId,
      title: seed.title,
      instance: seed.instance,
      ...(activate ? {} : { activate: false }),
    });
  }

  if (!activate) {
    return store.addTab(origin.layoutKey, origin.groupId, seed.kind, {
      panelId: seed.panelId,
      title: seed.title,
      instance: seed.instance,
      activate: false,
    });
  }

  const created = createChatSiblingGroupToRight(
    origin.layoutKey,
    origin.groupId,
  );
  if (created === null) {
    return null;
  }

  const panelId = store.addTab(origin.layoutKey, created.groupId, seed.kind, {
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
  if (panelId === null) {
    rollbackCreatedChatSiblingGroup(origin.layoutKey, created);
    return null;
  }
  return panelId;
}

function usesDocumentsGroup(worktreeKey: string): boolean {
  return (
    getWorkspaceLayoutMode(worktreeKey) !== 'minimal' &&
    filePanelPlacementPolicyForWorktreeKey(worktreeKey) === 'documents-group'
  );
}

function resolveDocumentsAnchor(
  worktreeKey: string,
  originChatTabId: string | null,
): { readonly layoutKey: string; readonly anchor: ChatPanelAnchor } | null {
  const layouts = usePanelLayoutStore.getState().layouts;
  for (const chatTabId of [
    originChatTabId,
    lastActiveChatKindTabId.get(worktreeKey),
  ]) {
    if (chatTabId == null) continue;
    const origin = findPanelByInstanceKey(worktreeKey, `chat:${chatTabId}`);
    const originLayout =
      origin === null ? undefined : layouts[origin.layoutKey];
    if (origin !== null && originLayout !== undefined) {
      const anchor = resolveChatPanelAnchor(originLayout, [chatTabId]);
      if (anchor !== null) {
        return { layoutKey: origin.layoutKey, anchor };
      }
    }
  }
  const layout = layouts[worktreeKey];
  if (layout === undefined) {
    return null;
  }
  const anchor = resolveChatPanelAnchor(layout, []);
  return anchor === null ? null : { layoutKey: worktreeKey, anchor };
}

function focusDocumentsGroup(layoutKey: string, groupId: string): void {
  const auxiliary = findAuxWindowForLayout(layoutKey);
  if (auxiliary !== null && !auxiliary.childWindow.closed) {
    focusAuxWindowForLayout(layoutKey);
    schedulePanelGroupFocus(auxiliary.childWindow.document, groupId);
  } else if (typeof document !== 'undefined') {
    schedulePanelGroupFocus(document, groupId);
  }
}

function ensureDocumentsGroup(
  layoutKey: string,
  anchorGroupId: string,
  activate: boolean,
): {
  readonly groupId: string;
  readonly created: CreatedChatSiblingGroup | null;
} | null {
  const layout = usePanelLayoutStore.getState().layouts[layoutKey];
  if (layout === undefined) {
    return null;
  }
  const reusable = pickReusableChatSiblingGroupId(layout, anchorGroupId);
  if (reusable !== null) {
    return { groupId: reusable, created: null };
  }
  const created = createChatSiblingGroupToRight(layoutKey, anchorGroupId, {
    activate,
  });
  if (created === null) {
    return null;
  }
  return { groupId: created.groupId, created };
}

function restoreAnchorChatSelection(
  layoutKey: string,
  anchor: ChatPanelAnchor,
): void {
  const group =
    usePanelLayoutStore.getState().layouts[layoutKey]?.groups[anchor.groupId];
  if (group !== undefined && group.activePanelId !== anchor.panelId) {
    usePanelLayoutStore
      .getState()
      .selectTab(layoutKey, anchor.groupId, anchor.panelId, { focus: false });
  }
}

function groupHoldsChat(layoutKey: string, groupId: string): boolean {
  return (
    usePanelLayoutStore
      .getState()
      .layouts[layoutKey]?.groups[groupId]?.tabs.some(
        (tab) => tab.kind === 'chat',
      ) === true
  );
}

type DocumentsPlacement =
  | { readonly kind: 'placed'; readonly panelId: string }
  | { readonly kind: 'failed' }
  | { readonly kind: 'no-anchor' };

function materializeFilePanelInDocumentsGroup(
  worktreeKey: string,
  seed: ChatTabPanelSeed,
  hint: FilePanelPlacementHint | undefined,
  activate: boolean,
): DocumentsPlacement {
  const originChatTabId =
    hint?.kind === 'beside-chat' ? hint.originChatTabId : null;
  const resolved = resolveDocumentsAnchor(worktreeKey, originChatTabId);
  if (resolved === null) {
    return { kind: 'no-anchor' };
  }
  const { layoutKey, anchor } = resolved;
  const originFileTabId = honoredSiblingOrigin(worktreeKey, hint, layoutKey);
  const panelId =
    (originFileTabId === null
      ? null
      : materializeFilePanelAsSibling(
          worktreeKey,
          seed,
          originFileTabId,
          activate,
        )) ?? addFileTabToDocumentsGroup(layoutKey, anchor, seed, activate);
  if (panelId === null) {
    return { kind: 'failed' };
  }
  if (activate) {
    restoreAnchorChatSelection(layoutKey, anchor);
  }
  return { kind: 'placed', panelId };
}

function honoredSiblingOrigin(
  worktreeKey: string,
  hint: FilePanelPlacementHint | undefined,
  layoutKey: string,
): string | null {
  if (hint?.kind !== 'file-sibling') {
    return null;
  }
  const originFile = findPanelByInstanceKey(
    worktreeKey,
    `file-diff:${hint.originFileTabId}`,
  );
  return originFile !== null &&
    originFile.layoutKey === layoutKey &&
    !groupHoldsChat(layoutKey, originFile.groupId)
    ? hint.originFileTabId
    : null;
}

function addFileTabToDocumentsGroup(
  layoutKey: string,
  anchor: ChatPanelAnchor,
  seed: ChatTabPanelSeed,
  activate: boolean,
): string | null {
  const destination = ensureDocumentsGroup(layoutKey, anchor.groupId, activate);
  if (destination === null) {
    return null;
  }
  const store = usePanelLayoutStore.getState();
  const options = {
    title: seed.title,
    instance: seed.instance,
    ...(activate ? {} : { activate: false }),
  };
  const panelId =
    store.addTab(layoutKey, destination.groupId, seed.kind, {
      ...options,
      panelId: seed.panelId,
    }) ?? store.addTab(layoutKey, destination.groupId, seed.kind, options);
  if (panelId === null && destination.created !== null) {
    rollbackCreatedChatSiblingGroup(layoutKey, destination.created);
  }
  return panelId;
}

function repairFilePanelPlacement(
  worktreeKey: string,
  fileTabId: string,
  originChatTabId: string | null,
  activate = true,
): boolean {
  const location = findPanelByInstanceKey(
    worktreeKey,
    `file-diff:${fileTabId}`,
  );
  if (location === null) {
    return true;
  }
  const resolved = resolveDocumentsAnchor(worktreeKey, originChatTabId);
  if (resolved === null || resolved.layoutKey !== location.layoutKey) {
    return true;
  }
  const { layoutKey, anchor } = resolved;
  const refuse = (): false => {
    if (activate) {
      restoreAnchorChatSelection(layoutKey, anchor);
      const selected =
        activeBoundTabId(usePanelLayoutStore.getState().layouts[layoutKey]) ??
        anchor.chatTabId;
      useChatStore
        .getState()
        .switchTab(selected, splitWorktreeKey(worktreeKey));
    }
    return false;
  };
  if (groupHoldsChat(layoutKey, location.groupId)) {
    const destination = ensureDocumentsGroup(
      layoutKey,
      anchor.groupId,
      activate,
    );
    if (destination === null) {
      return refuse();
    }
    if (
      !usePanelLayoutStore
        .getState()
        .movePanel(
          layoutKey,
          location.panelId,
          destination.groupId,
          'center',
          undefined,
          { activate },
        )
    ) {
      if (destination.created !== null) {
        rollbackCreatedChatSiblingGroup(layoutKey, destination.created);
      }
      return refuse();
    }
  }
  if (activate) restoreAnchorChatSelection(layoutKey, anchor);
  return true;
}

function materializeChatPanelFromForkPlacement(
  worktreeKey: string,
  tab: ChatTab,
  seed: ChatTabPanelSeed,
  chatTabs: readonly ChatTab[],
  activate: boolean,
): string | null {
  if (tab.kind === 'file' || seed.kind !== 'chat') {
    return null;
  }
  const source = tab.forkedFrom;
  if (!source || `${source.projectId}/${source.worktreeId}` !== worktreeKey) {
    return null;
  }

  const origin = findPanelByInstanceKey(worktreeKey, `chat:${source.chatId}`);
  if (origin === null) {
    return null;
  }

  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[origin.layoutKey];
  const group = layout?.groups[origin.groupId];
  const originPanel = group?.tabs.find(
    (candidate) => candidate.panelId === origin.panelId,
  );
  if (!layout || !group || !originPanel) {
    return null;
  }

  const panelId =
    store.addTab(origin.layoutKey, origin.groupId, seed.kind, {
      panelId: seed.panelId,
      title: seed.title,
      instance: seed.instance,
      ...(activate ? {} : { activate: false }),
    }) ??
    store.addTab(origin.layoutKey, origin.groupId, seed.kind, {
      title: seed.title,
      instance: seed.instance,
      ...(activate ? {} : { activate: false }),
    });
  if (panelId === null) {
    return null;
  }

  if (originPanel.pinned === true) {
    usePanelLayoutStore
      .getState()
      .setTabPinned(origin.layoutKey, origin.groupId, panelId, true);
  }

  const currentGroup =
    usePanelLayoutStore.getState().layouts[origin.layoutKey]?.groups[
      origin.groupId
    ];
  let predecessorPanelId = origin.panelId;
  const tabIndex = chatTabs.findIndex((candidate) => candidate.id === tab.id);
  const sourceIndex = chatTabs.findIndex(
    (candidate) => candidate.id === source.chatId,
  );
  for (let index = tabIndex - 1; index > sourceIndex; index -= 1) {
    const candidate = chatTabs[index];
    if (!candidate || candidate.kind === 'file') {
      continue;
    }
    const candidateSource = candidate.forkedFrom;
    if (
      !candidateSource ||
      candidateSource.projectId !== source.projectId ||
      candidateSource.worktreeId !== source.worktreeId ||
      candidateSource.chatId !== source.chatId
    ) {
      continue;
    }
    const candidateLocation = findPanelByInstanceKey(
      worktreeKey,
      `chat:${candidate.id}`,
    );
    if (
      candidateLocation !== null &&
      candidateLocation.layoutKey === origin.layoutKey &&
      candidateLocation.groupId === origin.groupId
    ) {
      predecessorPanelId = candidateLocation.panelId;
      break;
    }
  }
  const predecessorIndex =
    currentGroup?.tabs.findIndex(
      (candidate) => candidate.panelId === predecessorPanelId,
    ) ?? -1;
  if (predecessorIndex !== -1) {
    usePanelLayoutStore
      .getState()
      .reorderTab(
        origin.layoutKey,
        origin.groupId,
        panelId,
        predecessorIndex + 1,
      );
  }

  return panelId;
}

function activeGroupPanelId(
  layout: WorktreePanelLayout | undefined,
): string | null {
  if (!layout || layout.activeGroupId === null) return null;
  return layout.groups[layout.activeGroupId]?.activePanelId ?? null;
}

function activeBoundTabId(
  layout: WorktreePanelLayout | undefined,
): string | null {
  if (!layout || layout.activeGroupId === null) {
    return null;
  }
  const group = layout.groups[layout.activeGroupId];
  if (!group || group.activePanelId === null) {
    return null;
  }
  const tab = group.tabs.find(
    (candidate) => candidate.panelId === group.activePanelId,
  );
  return tab !== undefined ? boundChatTabId(tab) : null;
}

function restoredActiveTabIsUnbound(
  group: WorktreePanelLayout['groups'][string],
): boolean {
  const tab = group.tabs.find(
    (candidate) => candidate.panelId === group.activePanelId,
  );
  return (
    tab !== undefined &&
    tab.kind !== 'chat' &&
    tab.kind !== 'file-diff' &&
    boundChatTabId(tab) === null
  );
}

function runSweep(): void {
  syncing = true;
  lastSweepSettled = false;
  let settled = true;
  try {
    const panelState = usePanelLayoutStore.getState();
    const chatState = useChatStore.getState();

    const bindingsNow = collectBindingsByOwner(panelState.layouts);
    for (const [ownerKey, previous] of Array.from(
      lastFamilyBindings.entries(),
    )) {
      const current = bindingsNow.get(ownerKey);
      if (!current) {
        continue;
      }
      for (const [instanceKey, chatTabId] of Array.from(previous.entries())) {
        if (current.has(instanceKey)) {
          continue;
        }
        const wc = useChatStore.getState().worktreeChats[ownerKey];
        if (!wc?.tabs.some((tab) => tab.id === chatTabId)) {
          continue;
        }
        const { projectId, worktreeId } = splitWorktreeKey(ownerKey);
        useChatStore.getState().closeTab(chatTabId, { projectId, worktreeId });
      }
    }

    const selections = new Map<
      string,
      { projectId: string; worktreeId: string }
    >();
    const selected = activeChatSelection(chatState);
    if (selected) {
      selections.set(`${selected.projectId}/${selected.worktreeId}`, selected);
    }
    for (const selection of Array.from(selections.values())) {
      const worktreeKey = `${selection.projectId}/${selection.worktreeId}`;
      if (hasPendingAttentionLanding(worktreeKey)) {
        settled = false;
        continue;
      }
      const layoutBefore = panelState.layouts[worktreeKey];
      if (
        layoutBefore !== undefined &&
        chatState.worktreeChats[worktreeKey] !== undefined
      ) {
        const chatActiveBefore =
          chatState.worktreeChats[worktreeKey]?.activeTabId ?? null;
        const landingDrive =
          chatActiveBefore !== null &&
          takeAttentionLandingPanelTarget(worktreeKey, chatActiveBefore);
        const panelActiveBefore = activeBoundTabId(layoutBefore);
        const seenBefore =
          lastChatActiveTabId.has(worktreeKey) ||
          lastPanelActiveTabId.has(worktreeKey);
        const chatActiveChanged =
          seenBefore &&
          chatActiveBefore !== (lastChatActiveTabId.get(worktreeKey) ?? null);
        const panelActiveChanged =
          seenBefore &&
          panelActiveBefore !== (lastPanelActiveTabId.get(worktreeKey) ?? null);
        const lastActivePanel = lastActivePanelId.get(worktreeKey) ?? null;
        const activePanelLeft =
          lastActivePanel !== null &&
          !Object.values(layoutBefore.groups).some((group) =>
            group.tabs.some((tab) => tab.panelId === lastActivePanel),
          );

        const chatTabs =
          useChatStore.getState().worktreeChats[worktreeKey]?.tabs ?? [];
        const awaitingFirstList = awaitingFirstDesktopChatList(
          worktreeKey,
          chatState.chatStateSync[worktreeKey],
        );
        if (!awaitingFirstList)
          replaceOrphanedFinalChatPanel(worktreeKey, chatTabs);
        const chatTabIds = new Set(chatTabs.map((tab) => tab.id));
        for (const layoutKey of familyLayoutKeys(
          usePanelLayoutStore.getState().layouts,
          worktreeKey,
        )) {
          const layout = usePanelLayoutStore.getState().layouts[layoutKey];
          if (!layout) continue;
          for (const [groupId, group] of Object.entries(layout.groups)) {
            for (const tab of group.tabs) {
              const bound = boundChatTabId(tab);
              if (
                !awaitingFirstList &&
                bound !== null &&
                !chatTabIds.has(bound)
              ) {
                usePanelLayoutStore
                  .getState()
                  .closeTab(layoutKey, groupId, tab.panelId);
              }
            }
          }
        }

        const addedInstanceKeys = new Set<string>();
        const documentsGroup = usesDocumentsGroup(worktreeKey);
        const requestedFileTabId = pendingFileOpenIntents.get(worktreeKey);
        pendingFileOpenIntents.delete(worktreeKey);
        const reopenedFileOrigins = new Map<string, string | null>();
        const materializeOrder = documentsGroup
          ? [
              ...chatTabs.filter((tab) => tab.kind !== 'file'),
              ...chatTabs.filter((tab) => tab.kind === 'file'),
            ]
          : chatTabs;
        for (const tab of materializeOrder) {
          if (
            useChatStore.getState().closingChatTabs[worktreeKey]?.has(tab.id)
          ) {
            continue;
          }

          if (chatTabsAwaitingReplacementClose.has(tab.id)) {
            if (isUncloseableActiveChat(tab, worktreeKey)) {
              releaseReplacementCloseSuppression(tab.id);
            } else {
              continue;
            }
          }
          const seed = chatTabToPanelSeed(tab);
          const instanceKey = getPanelInstanceKey(seed);
          const activate =
            tab.id ===
            useChatStore.getState().worktreeChats[worktreeKey]?.activeTabId;
          if (findPanelByInstanceKey(worktreeKey, instanceKey) !== null) {
            if (tab.kind === 'file') {
              const hint = pendingFilePanelPlacements.get(tab.id);
              if (
                hint !== undefined &&
                (hint.kind !== 'beside-chat' || hint.activate !== false)
              ) {
                reopenedFileOrigins.set(
                  tab.id,
                  hint.kind === 'beside-chat' ? hint.originChatTabId : null,
                );
              }
              pendingFilePanelPlacements.delete(tab.id);
            }
            continue;
          }
          const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
          if (!layout) break;
          if (!landingDrive && tab === unplacedChatStarter(worktreeKey))
            continue;
          if (tab.kind === 'file' && documentsGroup) {
            const placement = materializeFilePanelInDocumentsGroup(
              worktreeKey,
              seed,
              pendingFilePanelPlacements.get(tab.id),
              activate,
            );
            if (placement.kind !== 'no-anchor') {
              pendingFilePanelPlacements.delete(tab.id);
            }
            if (placement.kind === 'placed') {
              addedInstanceKeys.add(instanceKey);
              continue;
            }
            if (placement.kind === 'failed') {
              useChatStore.getState().closeTab(tab.id, {
                projectId: selection.projectId,
                worktreeId: selection.worktreeId,
              });
              continue;
            }
          }
          const minimalDestination =
            getWorkspaceLayoutMode(worktreeKey) === 'minimal'
              ? ensureMinimalDestination(
                  worktreeKey,
                  seed.kind === 'file-diff' ? 'file-diff' : 'chat',
                )
              : null;
          const preferredGroupId =
            minimalDestination ?? pickContentTargetGroupId(layout);
          if (preferredGroupId === null) break;
          const addToPlacementGroup = (): string | null => {
            const groupId = placementGroupId(worktreeKey, preferredGroupId);
            if (groupId === null) {
              return null;
            }
            return (
              usePanelLayoutStore
                .getState()
                .addTab(worktreeKey, groupId, seed.kind, {
                  panelId: seed.panelId,
                  title: seed.title,
                  instance: seed.instance,
                  ...(activate ? {} : { activate: false }),
                }) ??
              usePanelLayoutStore
                .getState()
                .addTab(worktreeKey, groupId, seed.kind, {
                  title: seed.title,
                  instance: seed.instance,
                  ...(activate ? {} : { activate: false }),
                })
            );
          };
          const panelId =
            materializeChatPanelFromForkPlacement(
              worktreeKey,
              tab,
              seed,
              chatTabs,
              activate,
            ) ??
            (tab.kind === 'file'
              ? materializeFilePanelFromPlacement(worktreeKey, seed, activate)
              : null) ??
            addToPlacementGroup();
          if (tab.kind === 'file') {
            pendingFilePanelPlacements.delete(tab.id);
          }
          if (panelId !== null) {
            if (getWorkspaceLayoutMode(worktreeKey) === 'minimal') {
              removeMinimalDestinationProbe(
                worktreeKey,
                seed.kind === 'file-diff' ? 'side' : 'chat',
              );
            }
            addedInstanceKeys.add(instanceKey);
          }
        }

        for (const layoutKey of familyLayoutKeys(
          usePanelLayoutStore.getState().layouts,
          worktreeKey,
        )) {
          const layout = usePanelLayoutStore.getState().layouts[layoutKey];
          if (!layout) continue;
          for (const group of Object.values(layout.groups)) {
            for (const tab of group.tabs) {
              const bound = boundChatTabId(tab);
              if (bound === null) continue;
              const chatTab = chatTabs.find(
                (candidate) => candidate.id === bound,
              );
              if (chatTab !== undefined && tab.title !== chatTab.title) {
                usePanelLayoutStore
                  .getState()
                  .updateTabInstanceTitle(
                    worktreeKey,
                    tab.panelId,
                    chatTab.title,
                  );
              }
            }
          }
        }

        const chatActiveTab =
          useChatStore
            .getState()
            .worktreeChats[worktreeKey]?.tabs.find(
              (tab) =>
                tab.id ===
                useChatStore.getState().worktreeChats[worktreeKey]?.activeTabId,
            ) ?? undefined;
        const explicitFileOpen =
          chatActiveTab?.kind === 'file' &&
          (reopenedFileOrigins.has(chatActiveTab.id) ||
            requestedFileTabId === chatActiveTab.id);
        if (
          panelActiveChanged &&
          !chatActiveChanged &&
          !landingDrive &&
          !explicitFileOpen &&
          panelActiveBefore !== null &&
          panelActiveBefore !== chatActiveBefore
        ) {
          const choice = getLayoutChoice(worktreeKey);
          useChatStore.getState().switchTab(panelActiveBefore, {
            projectId: selection.projectId,
            worktreeId: selection.worktreeId,
          });
          if (activePanelLeft && choice !== panelActiveBefore)
            forgetClosedLayoutChoice(worktreeKey, [panelActiveBefore]);
        } else if (chatActiveTab !== undefined) {
          const seed = chatTabToPanelSeed(chatActiveTab);
          const instanceKey = getPanelInstanceKey(seed);
          const interactionDrive =
            landingDrive ||
            chatActiveChanged ||
            explicitFileOpen ||
            addedInstanceKeys.has(instanceKey);
          const shouldDrive = interactionDrive || !seenBefore;
          if (shouldDrive) {
            let canReveal = true;
            if (
              documentsGroup &&
              (chatActiveChanged || explicitFileOpen) &&
              chatActiveTab.kind === 'file' &&
              !addedInstanceKeys.has(instanceKey)
            ) {
              canReveal = repairFilePanelPlacement(
                worktreeKey,
                chatActiveTab.id,
                reopenedFileOrigins.get(chatActiveTab.id) ?? null,
              );
            }
            const location = canReveal
              ? findPanelByInstanceKey(worktreeKey, instanceKey)
              : null;
            const layout =
              location === null
                ? undefined
                : usePanelLayoutStore.getState().layouts[location.layoutKey];
            const group =
              location === null ? undefined : layout?.groups[location.groupId];
            const keepsRestoredUnboundSelection =
              !interactionDrive &&
              location !== null &&
              group !== undefined &&
              group.activePanelId !== location.panelId &&
              restoredActiveTabIsUnbound(group);
            if (location !== null && !keepsRestoredUnboundSelection) {
              const alreadyActive =
                layout !== undefined &&
                group !== undefined &&
                group.activePanelId === location.panelId &&
                (!interactionDrive ||
                  layout.activeGroupId === location.groupId);
              usePanelLayoutStore
                .getState()
                .ensureGroupExpanded(location.layoutKey, location.groupId, {
                  focus: interactionDrive,
                });
              if (!alreadyActive) {
                usePanelLayoutStore
                  .getState()
                  .selectTab(
                    location.layoutKey,
                    location.groupId,
                    location.panelId,
                    { focus: interactionDrive },
                  );
              }
              if (
                documentsGroup &&
                interactionDrive &&
                chatActiveTab.kind === 'file'
              ) {
                focusDocumentsGroup(location.layoutKey, location.groupId);
              }
            }
          }
        }

        const settledChats = useChatStore.getState().worktreeChats[worktreeKey];
        const settledActiveTabId = settledChats?.activeTabId ?? null;
        if (
          awaitingFirstList ||
          settledChats?.tabs.some(
            (tab) =>
              findPanelByInstanceKey(
                worktreeKey,
                getPanelInstanceKey(chatTabToPanelSeed(tab)),
              ) === null,
          ) === true
        )
          settled = false;
        lastChatActiveTabId.set(worktreeKey, settledActiveTabId);
        if (
          settledChats?.tabs.some(
            (tab) => tab.id === settledActiveTabId && tab.kind !== 'file',
          ) === true &&
          settledActiveTabId !== null
        ) {
          lastActiveChatKindTabId.set(worktreeKey, settledActiveTabId);
        }
        lastPanelActiveTabId.set(
          worktreeKey,
          activeBoundTabId(usePanelLayoutStore.getState().layouts[worktreeKey]),
        );
        lastActivePanelId.set(
          worktreeKey,
          activeGroupPanelId(
            usePanelLayoutStore.getState().layouts[worktreeKey],
          ),
        );
      }
    }

    const settledLayouts = usePanelLayoutStore.getState().layouts;
    const hiddenNow = collectHiddenChatTabIds(settledLayouts);
    const revealed = Array.from(lastHiddenChatTabIds).filter(
      (id) => !hiddenNow.has(id),
    );
    if (revealed.length > 0) {
      const chatStates = useChatStore.getState().worktreeChats;
      for (const chatId of revealed) {
        for (const [key, wc] of Object.entries(chatStates)) {
          if (
            wc.activeTabId === chatId &&
            wc.tabs.some((tab) => tab.id === chatId)
          ) {
            const { projectId, worktreeId } = splitWorktreeKey(key);
            useChatStore
              .getState()
              .switchTab(chatId, { projectId, worktreeId });
            break;
          }
        }
      }
    }
    useChatStore.getState().setHiddenChatTabIds(hiddenNow);
    lastHiddenChatTabIds = hiddenNow;

    if (chatTabsAwaitingReplacementClose.size > 0) {
      const liveChatTabIds = new Set<string>();
      for (const wc of Object.values(useChatStore.getState().worktreeChats)) {
        for (const tab of wc.tabs) {
          liveChatTabIds.add(tab.id);
        }
      }
      for (const chatTabId of Array.from(
        chatTabsAwaitingReplacementClose.keys(),
      )) {
        if (!liveChatTabIds.has(chatTabId)) {
          releaseReplacementCloseSuppression(chatTabId);
        }
      }
    }

    lastFamilyBindings = collectBindingsByOwner(
      usePanelLayoutStore.getState().layouts,
    );
    lastSweepSettled = settled;
  } finally {
    syncing = false;
  }
}

function scheduleSweep(): void {
  if (syncing || pendingSweep) {
    return;
  }
  pendingSweep = true;
  queueMicrotask((): void => {
    if (!pendingSweep) {
      return;
    }
    pendingSweep = false;
    runSweep();
  });
}

function canSkipSweepForStreamedContent(
  selection: ReturnType<typeof activeChatSelection>,
): boolean {
  if (
    !lastSweepSettled ||
    chatTabsAwaitingReplacementClose.size > 0 ||
    pendingFilePanelPlacements.size > 0 ||
    pendingFileOpenIntents.size > 0
  )
    return false;
  if (!selection) return true;
  const key = `${selection.projectId}/${selection.worktreeId}`;
  return (
    !hasPendingAttentionLanding(key) && !hasAttentionLandingPanelTarget(key)
  );
}

export function initChatPanelSync(): void {
  if (installed) {
    return;
  }
  installed = true;
  installPanelTabCloseGuard();
  unsubscribeFileOpen = subscribeFilePanelOpen((intent): void => {
    pendingFileOpenIntents.set(intent.worktreeKey, intent.fileTabId);
    if (intent.previousChatTabId !== null) {
      lastActiveChatKindTabId.set(intent.worktreeKey, intent.previousChatTabId);
    }
    scheduleSweep();
  });

  let previousChatChats = useChatStore.getState().worktreeChats;
  let previousChatSelection = activeChatSelection(useChatStore.getState());
  let previousClosingChatTabs = useChatStore.getState().closingChatTabs;
  unsubscribeChat = useChatStore.subscribe((state) => {
    const selection = activeChatSelection(state);
    const chatsChanged =
      state.worktreeChats !== previousChatChats &&
      !(
        canSkipSweepForStreamedContent(selection) &&
        onlyStreamedChatContentChanged(previousChatChats, state.worktreeChats)
      );
    const selectionChanged = selection !== previousChatSelection;
    const closingTabsChanged =
      state.closingChatTabs !== previousClosingChatTabs;
    previousChatChats = state.worktreeChats;
    previousChatSelection = selection;
    previousClosingChatTabs = state.closingChatTabs;
    if (!syncing && (chatsChanged || selectionChanged || closingTabsChanged)) {
      scheduleSweep();
    }
  });

  let previousLayouts = usePanelLayoutStore.getState().layouts;
  unsubscribePanels = usePanelLayoutStore.subscribe((state) => {
    const layoutsChanged = state.layouts !== previousLayouts;
    previousLayouts = state.layouts;
    if (!syncing && layoutsChanged) {
      scheduleSweep();
    }
  });

  scheduleSweep();
}

export function getChatPanelSyncOwnerKeys(): string[] {
  const selected = activeChatSelection(useChatStore.getState());
  return selected ? [`${selected.projectId}/${selected.worktreeId}`] : [];
}

export function requestFilePanelPlacementBesideChat(
  fileTabId: string,
  originChatTabId: string,
  options?: { activate?: boolean },
): () => void {
  const placement: FilePanelPlacementHint = {
    kind: 'beside-chat',
    originChatTabId,
    activate: options?.activate !== false,
  };
  pendingFilePanelPlacements.set(fileTabId, placement);
  scheduleSweep();
  return (): void => {
    if (pendingFilePanelPlacements.get(fileTabId) === placement) {
      pendingFilePanelPlacements.delete(fileTabId);
    }
  };
}

export function requestFilePanelPlacementAsSibling(
  fileTabId: string,
  originFileTabId: string,
): void {
  if (fileTabId === originFileTabId) {
    return;
  }
  pendingFilePanelPlacements.set(fileTabId, {
    kind: 'file-sibling',
    originFileTabId,
  });
  scheduleSweep();
}

export function settleFilePanelOpen(
  worktreeKey: string,
  fileTabId: string,
  options: { activate?: boolean; originChatTabId?: string } = {},
): boolean {
  if (!usesDocumentsGroup(worktreeKey)) return true;
  if (pendingSweep) {
    pendingSweep = false;
    runSweep();
  }
  const tabs = useChatStore.getState().worktreeChats[worktreeKey]?.tabs;
  if (!tabs?.some((tab) => tab.id === fileTabId)) {
    pendingFilePanelPlacements.delete(fileTabId);
    return false;
  }
  if (resolveDocumentsAnchor(worktreeKey, null) === null) return true;
  if (
    !repairFilePanelPlacement(
      worktreeKey,
      fileTabId,
      options.originChatTabId ?? null,
      options.activate === true,
    )
  ) {
    return false;
  }
  const panel = findPanelByInstanceKey(worktreeKey, `file-diff:${fileTabId}`);
  return panel !== null && !groupHoldsChat(panel.layoutKey, panel.groupId);
}

export function placeFilePanelsBesideChat(
  projectId: string,
  worktreeId: string,
  fileTabIds: readonly string[],
  originChatTabId: string,
  options?: { activate?: boolean },
): string | null {
  const activate = options?.activate !== false;
  if (fileTabIds.length === 0) return null;
  for (const fileTabId of fileTabIds) {
    pendingFilePanelPlacements.set(fileTabId, {
      kind: 'beside-chat',
      originChatTabId,
      activate,
    });
  }
  if (pendingSweep) {
    pendingSweep = false;
    runSweep();
  }

  const worktreeKey = `${projectId}/${worktreeId}`;
  const documents = usesDocumentsGroup(worktreeKey)
    ? resolveDocumentsAnchor(worktreeKey, originChatTabId)
    : null;
  const origin =
    documents !== null
      ? { layoutKey: documents.layoutKey, groupId: documents.anchor.groupId }
      : findPanelByInstanceKey(worktreeKey, `chat:${originChatTabId}`);
  const store = usePanelLayoutStore.getState();
  const firstFile = findPanelByInstanceKey(
    worktreeKey,
    `file-diff:${fileTabIds[0]}`,
  );
  const layoutKey = origin?.layoutKey ?? firstFile?.layoutKey;
  if (!layoutKey) return null;
  const layout = store.layouts[layoutKey];
  if (!layout) return null;
  if (!activate) return firstFile?.groupId ?? null;

  let targetGroupId = origin
    ? pickReusableChatSiblingGroupId(layout, origin.groupId)
    : firstFile?.groupId;
  let createdGroup: ReturnType<typeof createChatSiblingGroupToRight> = null;
  if (!targetGroupId && origin) {
    createdGroup = createChatSiblingGroupToRight(layoutKey, origin.groupId);
    targetGroupId = createdGroup?.groupId;
  }
  if (!targetGroupId) return null;
  let placedPanelCount = 0;
  for (const fileTabId of fileTabIds) {
    const panel = findPanelByInstanceKey(worktreeKey, `file-diff:${fileTabId}`);
    if (!panel || panel.layoutKey !== layoutKey) continue;
    if (panel.groupId !== targetGroupId) {
      if (!store.movePanel(layoutKey, panel.panelId, targetGroupId, 'center')) {
        continue;
      }
    }
    const placed = findPanelByInstanceKey(
      worktreeKey,
      `file-diff:${fileTabId}`,
    );
    if (placed?.layoutKey !== layoutKey || placed.groupId !== targetGroupId) {
      continue;
    }
    placedPanelCount += 1;
    const current =
      usePanelLayoutStore.getState().layouts[layoutKey]?.groups[targetGroupId];
    if (current) {
      store.reorderTab(
        layoutKey,
        targetGroupId,
        panel.panelId,
        current.tabs.length - 1,
      );
    }
  }

  if (placedPanelCount === 0) {
    if (createdGroup) {
      rollbackCreatedChatSiblingGroup(layoutKey, createdGroup);
    }
    return null;
  }

  const first = findPanelByInstanceKey(
    worktreeKey,
    `file-diff:${fileTabIds[0]}`,
  );
  if (first?.groupId === targetGroupId) {
    store.selectTab(layoutKey, targetGroupId, first.panelId);
    if (documents !== null) focusDocumentsGroup(layoutKey, targetGroupId);
  }
  if (documents !== null && documents.layoutKey === layoutKey) {
    restoreAnchorChatSelection(layoutKey, documents.anchor);
  }
  return targetGroupId;
}

export function forgetChatPanelSyncWorktree(worktreeKey: string): void {
  lastChatActiveTabId.delete(worktreeKey);
  lastActiveChatKindTabId.delete(worktreeKey);
  pendingFileOpenIntents.delete(worktreeKey);
  lastPanelActiveTabId.delete(worktreeKey);
  lastActivePanelId.delete(worktreeKey);
}

export function resetChatPanelSyncForTests(): void {
  unsubscribeChat?.();
  unsubscribePanels?.();
  unsubscribeFileOpen?.();
  unsubscribeFileOpen = null;
  pendingFileOpenIntents.clear();
  unsubscribeChat = null;
  unsubscribePanels = null;
  setPanelTabCloseGuard(undefined);
  installed = false;
  syncing = false;
  pendingSweep = false;
  lastFamilyBindings = new Map();
  lastChatActiveTabId.clear();
  lastActiveChatKindTabId.clear();
  lastPanelActiveTabId.clear();
  lastActivePanelId.clear();
  lastHiddenChatTabIds = new Set();
  pendingFilePanelPlacements.clear();
  for (const chatTabId of Array.from(chatTabsAwaitingReplacementClose.keys())) {
    releaseReplacementCloseSuppression(chatTabId);
  }
}

export type ContentPanelSeed = ChatTabPanelSeed;

export interface ContentPanelOrigin {
  readonly fileTabId?: string;
  readonly chatTabId?: string;
}

export type ContentPanelIntent =
  | { readonly kind: 'auto' }
  | {
      readonly kind: 'group';
      readonly groupId: string;
      readonly layoutKey?: string;
    };

export interface OpenContentPanelOptions {
  readonly origin?: ContentPanelOrigin;
  readonly intent?: ContentPanelIntent;
}

export type ContentPanelOpenResult =
  | {
      readonly status: 'revealed' | 'placed';
      readonly location: PanelInstanceLocation;
    }
  | { readonly status: 'unavailable' | 'failed' };

type GroupContentPanelIntent = Extract<ContentPanelIntent, { kind: 'group' }>;

function revealExistingContentPanel(
  worktreeKey: string,
  instanceKey: string,
): ContentPanelOpenResult | null {
  const location = findPanelByInstanceKey(worktreeKey, instanceKey);
  if (location === null) return null;
  revealPanel(location);
  return { status: 'revealed', location };
}

function hasMainPanelLayout(worktreeKey: string): boolean {
  return usePanelLayoutStore.getState().layouts[worktreeKey] !== undefined;
}

function addContentTab(
  layoutKey: string,
  groupId: string,
  seed: ContentPanelSeed,
): string | null {
  const store = usePanelLayoutStore.getState();
  const options = {
    title: seed.title,
    ...(Object.keys(seed.instance).length > 0
      ? { instance: seed.instance }
      : {}),
  };
  return (
    store.addTab(layoutKey, groupId, seed.kind, {
      ...options,
      panelId: seed.panelId,
    }) ?? store.addTab(layoutKey, groupId, seed.kind, options)
  );
}

function placeContentPanelBesideOrigin(
  worktreeKey: string,
  seed: ContentPanelSeed,
  origin: ContentPanelOrigin | undefined,
): string | null {
  if (origin?.fileTabId) {
    return materializeFilePanelAsSibling(
      worktreeKey,
      seed,
      origin.fileTabId,
      true,
    );
  }
  if (origin?.chatTabId) {
    return materializeContentBesideChat(
      worktreeKey,
      seed,
      origin.chatTabId,
      true,
    );
  }
  return null;
}

function placeContentPanelAutomatically(
  worktreeKey: string,
  seed: ContentPanelSeed,
  origin: ContentPanelOrigin | undefined,
): string | null {
  const besideOrigin = placeContentPanelBesideOrigin(worktreeKey, seed, origin);
  if (besideOrigin !== null) return besideOrigin;
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (layout === undefined) return null;
  const groupId =
    getWorkspaceLayoutMode(worktreeKey) === 'minimal'
      ? ensureMinimalDestination(worktreeKey, 'file-diff')
      : pickContentTargetGroupId(layout);
  return groupId === null ? null : addContentTab(worktreeKey, groupId, seed);
}

function placeContentPanelInGroup(
  worktreeKey: string,
  seed: ContentPanelSeed,
  intent: GroupContentPanelIntent,
): string | null {
  const layoutKey = intent.layoutKey ?? worktreeKey;
  const inFamily =
    layoutKey === worktreeKey ||
    getAuxPanelLayoutOwnerKey(layoutKey) === worktreeKey;
  return inFamily ? addContentTab(layoutKey, intent.groupId, seed) : null;
}

export async function openContentPanel(
  worktreeKey: string,
  seed: ContentPanelSeed,
  options: OpenContentPanelOptions = {},
): Promise<ContentPanelOpenResult> {
  const instanceKey = getPanelInstanceKey(seed);
  const existing = revealExistingContentPanel(worktreeKey, instanceKey);
  if (existing !== null) return existing;
  if (!hasMainPanelLayout(worktreeKey)) {
    await ensureWorktreePanelLayout(worktreeKey);
    const hydrated = revealExistingContentPanel(worktreeKey, instanceKey);
    if (hydrated !== null) return hydrated;
    if (!hasMainPanelLayout(worktreeKey)) return { status: 'unavailable' };
  }
  const intent: ContentPanelIntent = options.intent ?? { kind: 'auto' };
  const panelId =
    intent.kind === 'group'
      ? placeContentPanelInGroup(worktreeKey, seed, intent)
      : placeContentPanelAutomatically(worktreeKey, seed, options.origin);
  const location =
    panelId === null ? null : findPanelLocation(worktreeKey, panelId);
  if (location === null) return { status: 'failed' };
  revealPanel(location);
  return { status: 'placed', location };
}

export interface ContentPanelPlacementRequest {
  readonly worktreeKey: string;
  readonly seed: ContentPanelSeed;
  readonly origin?: ContentPanelOrigin;
  readonly revealExisting?: (location: PanelInstanceLocation) => void;
}

export type ContentPanelPlacementResult =
  | { readonly outcome: 'revealed'; readonly location: PanelInstanceLocation }
  | { readonly outcome: 'placed'; readonly location: PanelInstanceLocation }
  | { readonly outcome: 'unavailable' };

export async function placeOrRevealContentPanel(
  request: ContentPanelPlacementRequest,
): Promise<ContentPanelPlacementResult> {
  const { worktreeKey, seed, origin } = request;
  const revealExisting = request.revealExisting ?? revealPanel;
  const instanceKey = getPanelInstanceKey(seed);
  let existing = findPanelByInstanceKey(worktreeKey, instanceKey);
  if (existing === null && !hasMainPanelLayout(worktreeKey)) {
    await ensureWorktreePanelLayout(worktreeKey);
    existing = findPanelByInstanceKey(worktreeKey, instanceKey);
  }
  if (existing !== null) {
    revealExisting(existing);
    return { outcome: 'revealed', location: existing };
  }
  if (!hasMainPanelLayout(worktreeKey)) return { outcome: 'unavailable' };
  const panelId = placeContentPanelAutomatically(worktreeKey, seed, origin);
  const location =
    panelId === null ? null : findPanelLocation(worktreeKey, panelId);
  return location === null
    ? { outcome: 'unavailable' }
    : { outcome: 'placed', location };
}

export async function openChangeDiagram(
  worktreeKey: string,
  origin?: ContentPanelOrigin,
): Promise<void> {
  await openContentPanel(
    worktreeKey,
    {
      kind: 'change-diagram',
      panelId: `change-diagram-${worktreeKey}`,
      title: 'Change Diagram',
      instance: {},
    },
    origin ? { origin } : {},
  );
}
