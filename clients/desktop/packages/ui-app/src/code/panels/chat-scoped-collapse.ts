import { useEffect } from 'react';
import {
  isSidePanelFoldedForWidth,
  setSidePanelReopenWhenWide,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from './panel-layout-store';
import {
  groupHiddenTabPredicate,
  isChatScopedPanelKind,
} from './panel-chat-scope';

/**
 * Each chat tab keeps its own side view open or closed.
 *
 * A side view is a group that shows one chat's content beside it (the Side
 * Panel in Minimal mode, any group of only chat-scoped tabs in Advanced). Its
 * tabs already follow the selected chat (`panel-chat-scope`); this makes its
 * open/closed state follow too. Whatever the user does to the side view in
 * one chat is remembered for that chat only, survives restarts, and comes
 * back when that chat is selected again. A chat with nothing remembered
 * keeps the view as it is.
 *
 * A side view that holds only other chats' tabs folds away instead of
 * leaving an empty pane: on a switch to a chat with nothing there, and when
 * the chat closes its last tab there. It opens again when the chat gets a tab
 * there or a chat with tabs there is selected. That fold is not the chat's
 * choice, so it is never remembered. A side view with no tabs at all (the
 * Side Panel's surface picker) is left as it is.
 */

const STORAGE_KEY = 'canopy.panels.chatSideViewCollapsed.v1';
/** Minimal mode's Side Panel. */
const SIDE_PANEL_GROUP_ID = 'group-extras';
/** Bounds the remembered chats so storage cannot grow without end. */
const MAX_REMEMBERED = 400;

/** `${layoutKey}\u0000${groupId}\u0000${chatTabId}` → collapsed. */
type Memory = Map<string, boolean>;

let memory: Memory | null = null;

function readMemory(): Memory {
  if (memory !== null) return memory;
  memory = new Map();
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            typeof entry[1] === 'boolean'
          ) {
            memory.set(entry[0], entry[1]);
          }
        }
      }
    }
  } catch {
    // Unreadable memory starts empty.
  }
  return memory;
}

function writeMemory(next: Memory): void {
  while (next.size > MAX_REMEMBERED) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY,
      JSON.stringify([...next.entries()]),
    );
  } catch {
    // Storage full or unavailable: the memory still holds for this session.
  }
}

function memoryKey(
  layoutKey: string,
  groupId: string,
  chatTabId: string,
): string {
  return `${layoutKey}\u0000${groupId}\u0000${chatTabId}`;
}

function remember(key: string, collapsed: boolean): void {
  const current = readMemory();
  if (current.get(key) === collapsed) return;
  // Re-insert so the most recent entries survive the bound.
  current.delete(key);
  current.set(key, collapsed);
  writeMemory(current);
}

/** A side view's state on a sync that keeps the same chat selected. */
interface SameChatSideView {
  /** It holds tabs, all of them other chats'. */
  readonly holdsOnlyOthers: boolean;
  /** Tabs it shows for the selected chat, now and at the previous sync. */
  readonly shown: number;
  readonly shownBefore: number;
  readonly collapsed: boolean;
  /** It was folded while it held only other chats' tabs. */
  readonly foldedEmpty: boolean;
  /** The selected chat last chose to keep it closed. */
  readonly rememberedClosed: boolean;
  /** It is the Side Panel, folded because the window is too narrow. */
  readonly foldedForWidth: boolean;
}

/**
 * What a side view does while the selected chat stays the same: fold when
 * the chat closes its last tab there and other chats' tabs remain; open a
 * view folded for being empty (on a switch to a chat with nothing there) once
 * the chat gets a tab there, unless the chat chose to keep it closed. A fold
 * from closing the last tab doesn't count as folded for being empty. A Side
 * Panel also folded for a narrow window opens only once the window widens.
 */
function sameChatSideViewAction(
  view: SameChatSideView,
): 'fold' | 'open' | 'reopenWhenWide' | 'none' {
  if (view.holdsOnlyOthers && !view.collapsed && view.shownBefore > 0) {
    return 'fold';
  }
  if (
    view.shown > 0 &&
    view.collapsed &&
    view.foldedEmpty &&
    !view.rememberedClosed
  ) {
    return view.foldedForWidth ? 'reopenWhenWide' : 'open';
  }
  return 'none';
}

/** Groups that only show the selected chat's own content. */
function sideViewGroupIds(layout: WorktreePanelLayout): string[] {
  const ids: string[] = [];
  for (const [groupId, group] of Object.entries(layout.groups)) {
    if (group.tabs.some((tab) => tab.kind === 'chat')) continue;
    if (
      groupId === SIDE_PANEL_GROUP_ID ||
      (group.tabs.length > 0 &&
        group.tabs.every((tab) => isChatScopedPanelKind(tab.kind)))
    ) {
      ids.push(groupId);
    }
  }
  return ids;
}

/** Keeps the side views of `layoutKey` open or closed per chat tab. */
export function useChatScopedSideViewCollapse(layoutKey: string): void {
  useEffect(() => {
    // Null at first, so the first sync restores the current chat's own state
    // (after a restart, or when this layout mounts) instead of overwriting it.
    let previousChat: string | null = null;
    let applying = false;
    /**
     * Restores the layout refused (a maximized group blocks collapse and
     * expand): groupId → the state the chat wants and the state the group had
     * when it was refused. Retried until it lands; dropped if the user changes
     * the group first, since what they did then wins.
     */
    let pending = new Map<
      string,
      { readonly wanted: boolean; readonly refusedAt: boolean }
    >();
    /**
     * Side views folded while they held only other chats' tabs, whoever
     * folded them: a tab for the selected chat opens them again.
     */
    const foldedEmpty = new Set<string>();
    /**
     * Side views folded because the selected chat closed its last tab there.
     * The person closed it, so the New tab the Side Panel then gets for that
     * chat must not open it again (CAN-9541). The chat then remembers it
     * closed, so only a reveal (which expands it) opens it. Cleared on a chat
     * switch and once the view opens.
     */
    const closedLast = new Set<string>();
    /**
     * Each side view's shown tab count at the end of the previous sync. Syncs
     * that run while this one applies a change return early; the outer sync
     * records the counts after its own changes, so none is lost.
     */
    let shownBefore = new Map<string, number>();
    const apply = (groupId: string, wanted: boolean): boolean => {
      const store = usePanelLayoutStore.getState();
      return wanted
        ? store.collapseGroup(layoutKey, groupId)
        : store.expandGroup(layoutKey, groupId, { focus: false });
    };
    const applyOrQueue = (
      groupId: string,
      wanted: boolean,
      collapsed: boolean,
    ): void => {
      if (!apply(groupId, wanted)) {
        pending.set(groupId, { wanted, refusedAt: collapsed });
      }
    };
    const sync = (): void => {
      if (applying) return;
      const layout = usePanelLayoutStore.getState().layouts[layoutKey];
      const chat = layout?.chatScope?.activeChatTabId ?? null;
      if (layout === undefined || chat === null) {
        previousChat = chat;
        pending = new Map();
        foldedEmpty.clear();
        closedLast.clear();
        shownBefore = new Map();
        return;
      }
      const groupIds = sideViewGroupIds(layout);
      const current = (): WorktreePanelLayout | undefined =>
        usePanelLayoutStore.getState().layouts[layoutKey];
      const collapsedOf = (groupId: string): boolean | undefined => {
        const group = current()?.groups[groupId];
        return group === undefined ? undefined : group.collapsed !== undefined;
      };
      // Tab counts per group, kept until the layout changes.
      let countedLayout: WorktreePanelLayout | undefined;
      const counts = new Map<string, { shown: number; total: number }>();
      const countsOf = (groupId: string): { shown: number; total: number } => {
        const latest = current();
        if (latest !== countedLayout) {
          countedLayout = latest;
          counts.clear();
        }
        let count = counts.get(groupId);
        if (count === undefined) {
          const group = latest?.groups[groupId];
          if (latest === undefined || group === undefined) {
            count = { shown: 0, total: 0 };
          } else {
            const isHidden = groupHiddenTabPredicate(group, latest.chatScope);
            count = {
              shown: group.tabs.filter((tab) => !isHidden(tab)).length,
              total: group.tabs.length,
            };
          }
          counts.set(groupId, count);
        }
        return count;
      };
      /** Whether the group holds tabs, all of them other chats'. */
      const holdsOnlyOthers = (groupId: string): boolean => {
        const { shown, total } = countsOf(groupId);
        return shown === 0 && total > 0;
      };
      for (const groupId of [...foldedEmpty]) {
        // A fold the user undid, or a group that left, is no longer ours.
        if (collapsedOf(groupId) !== true) foldedEmpty.delete(groupId);
      }
      for (const groupId of [...closedLast]) {
        // A fold still waiting to land (refused under a maximize) stays ours.
        if (collapsedOf(groupId) !== true && !pending.has(groupId)) {
          closedLast.delete(groupId);
        }
      }
      applying = true;
      try {
        if (chat !== previousChat) {
          // A different chat: bring back what it had.
          previousChat = chat;
          pending = new Map();
          // Another chat didn't close it: for that chat it is folded empty.
          for (const groupId of closedLast) {
            if (collapsedOf(groupId) === true) foldedEmpty.add(groupId);
          }
          closedLast.clear();
          for (const groupId of groupIds) {
            const collapsed = collapsedOf(groupId);
            if (collapsed === undefined) continue;
            const empty = holdsOnlyOthers(groupId);
            const remembered = readMemory().get(
              memoryKey(layoutKey, groupId, chat),
            );
            const wasFoldedEmpty = foldedEmpty.delete(groupId);
            // Nothing to show folds; content opens what an empty fold shut,
            // unless this chat chose to keep it closed.
            const wanted = empty
              ? true
              : (remembered ?? (wasFoldedEmpty ? false : undefined));
            if (wanted === undefined) continue;
            if (
              groupId === SIDE_PANEL_GROUP_ID &&
              isSidePanelFoldedForWidth(layoutKey)
            ) {
              // Folded for a narrow window: it stays folded until the window
              // widens, then opens unless this chat had it closed.
              setSidePanelReopenWhenWide(layoutKey, !wanted);
              continue;
            }
            if (wanted === collapsed) continue;
            applyOrQueue(groupId, wanted, collapsed);
          }
        } else {
          // The same chat: retry what was refused, unless the user moved on.
          for (const [groupId, entry] of [...pending]) {
            const collapsed = collapsedOf(groupId);
            if (
              collapsed === undefined ||
              collapsed === entry.wanted ||
              collapsed !== entry.refusedAt
            ) {
              pending.delete(groupId);
              continue;
            }
            if (apply(groupId, entry.wanted)) pending.delete(groupId);
          }
          for (const groupId of groupIds) {
            if (pending.has(groupId)) continue;
            const collapsed = collapsedOf(groupId);
            if (collapsed === undefined) continue;
            const { shown } = countsOf(groupId);
            const action = sameChatSideViewAction({
              holdsOnlyOthers: holdsOnlyOthers(groupId),
              shown,
              shownBefore: shownBefore.get(groupId) ?? 0,
              collapsed,
              foldedEmpty: foldedEmpty.has(groupId),
              rememberedClosed:
                readMemory().get(memoryKey(layoutKey, groupId, chat)) === true,
              foldedForWidth:
                groupId === SIDE_PANEL_GROUP_ID &&
                isSidePanelFoldedForWidth(layoutKey),
            });
            // A view showing this chat's tabs is no longer folded for being
            // empty, whatever happens to it now.
            if (shown > 0) foldedEmpty.delete(groupId);
            if (action === 'fold') {
              closedLast.add(groupId);
              applyOrQueue(groupId, true, collapsed);
            } else if (action === 'open') {
              applyOrQueue(groupId, false, collapsed);
            } else if (action === 'reopenWhenWide') {
              setSidePanelReopenWhenWide(layoutKey, true);
            }
          }
        }
      } finally {
        applying = false;
      }
      shownBefore = new Map(
        groupIds.map((groupId) => [groupId, countsOf(groupId).shown]),
      );
      const othersOnly = new Set(groupIds.filter(holdsOnlyOthers));
      for (const groupId of othersOnly) {
        if (closedLast.has(groupId)) continue;
        if (collapsedOf(groupId) === true) foldedEmpty.add(groupId);
      }
      // Remember what this chat's side views are now; a group still waiting
      // to be restored keeps what the chat wants.
      for (const groupId of groupIds) {
        if (pending.has(groupId)) continue;
        // A view with nothing to show for this chat is not its choice.
        if (othersOnly.has(groupId)) continue;
        // A Side Panel folded for a narrow window is not the chat's choice.
        if (
          groupId === SIDE_PANEL_GROUP_ID &&
          isSidePanelFoldedForWidth(layoutKey)
        ) {
          continue;
        }
        const collapsed = collapsedOf(groupId);
        if (collapsed === undefined) continue;
        remember(memoryKey(layoutKey, groupId, chat), collapsed);
      }
    };
    sync();
    return usePanelLayoutStore.subscribe(sync);
  }, [layoutKey]);
}
