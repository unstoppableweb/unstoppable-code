import { create } from 'zustand';
import { namesPairedComputer } from '@/lib/paired-storage';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';

export const ACTIVITY_CARD_ELEMENT_ID = 'worktree-activity-card';

/**
 * Where the chats whose card the user hid are kept, so the choice survives a
 * restart. A renderer-only UI choice, like the other `canopy.*` keys.
 */
export const ACTIVITY_CARD_HIDDEN_STORAGE_KEY =
  'canopy.activityCard.hiddenChats';

/**
 * Where the sections hidden from the card are kept: one list for every
 * project on this device, since not caring about a section is a personal
 * taste, not a project's.
 */
export const ACTIVITY_CARD_HIDDEN_SECTIONS_STORAGE_KEY =
  'canopy.activityCard.hiddenSections';

/** A chat's key: its worktree panel key, then its chat tab id. */
export function activityCardChatKey(
  worktreeKey: string,
  chatTabId: string,
): string {
  return `${worktreeKey}/${chatTabId}`;
}

/** The chats whose card is hidden, by chat key. */
type HiddenChats = Readonly<Record<string, true>>;

function readStringList(storageKey: string): readonly string[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeStringList(storageKey: string, keys: readonly string[]): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(keys));
  } catch {
    // Storage full or unavailable: the choice still holds for this session.
  }
}

function readHiddenChats(): HiddenChats {
  const hidden: Record<string, true> = {};
  for (const key of readStringList(ACTIVITY_CARD_HIDDEN_STORAGE_KEY)) {
    if (!namesPairedComputer(key)) hidden[key] = true;
  }
  return hidden;
}

function writeHiddenChats(hidden: HiddenChats): void {
  writeStringList(
    ACTIVITY_CARD_HIDDEN_STORAGE_KEY,
    // A paired computer's chat is remembered for this session only.
    // shortcut: keys of closed chats stay stored, prune them if the list grows.
    Object.keys(hidden).filter((key) => !namesPairedComputer(key)),
  );
}

interface ActivityCardState {
  /**
   * Each chat remembers whether its card is hidden, so switching chats shows
   * each one as it was left. A chat never toggled shows its card.
   */
  readonly hiddenChats: HiddenChats;
  /**
   * The chat panel that last had focus, by worktree panel key. The card
   * follows it, and stays with it while focus moves to a non-chat panel.
   * Kept for this session only.
   */
  readonly focusedChatPanels: Readonly<Record<string, string>>;
  /** Section ids the person hid from the card, on this device. */
  readonly hiddenSections: ReadonlySet<string>;
  readonly toggle: (chatKey: string) => void;
  /** Shows the card for `chatKey`, remembering the choice like a toggle. */
  readonly show: (chatKey: string) => void;
  readonly setFocusedChatPanel: (worktreeKey: string, panelId: string) => void;
  readonly setSectionHidden: (sectionId: string, hidden: boolean) => void;
}

export const useActivityCardStore = create<ActivityCardState>((set) => ({
  hiddenChats: readHiddenChats(),
  focusedChatPanels: {},
  hiddenSections: new Set(
    readStringList(ACTIVITY_CARD_HIDDEN_SECTIONS_STORAGE_KEY),
  ),
  toggle: (chatKey): void =>
    set((state) => {
      const { [chatKey]: wasHidden, ...rest } = state.hiddenChats;
      const hiddenChats: HiddenChats = wasHidden
        ? rest
        : { ...state.hiddenChats, [chatKey]: true };
      writeHiddenChats(hiddenChats);
      return { hiddenChats };
    }),
  show: (chatKey): void =>
    set((state) => {
      if (!state.hiddenChats[chatKey]) return state;
      const hiddenChats: Record<string, true> = { ...state.hiddenChats };
      delete hiddenChats[chatKey];
      writeHiddenChats(hiddenChats);
      return { hiddenChats };
    }),
  setSectionHidden: (sectionId, hidden): void =>
    set((state) => {
      if (state.hiddenSections.has(sectionId) === hidden) return state;
      const hiddenSections = new Set(state.hiddenSections);
      if (hidden) hiddenSections.add(sectionId);
      else hiddenSections.delete(sectionId);
      writeStringList(ACTIVITY_CARD_HIDDEN_SECTIONS_STORAGE_KEY, [
        ...hiddenSections,
      ]);
      return { hiddenSections };
    }),
  setFocusedChatPanel: (worktreeKey, panelId): void =>
    set((state) =>
      state.focusedChatPanels[worktreeKey] === panelId
        ? state
        : {
            focusedChatPanels: {
              ...state.focusedChatPanels,
              [worktreeKey]: panelId,
            },
          },
    ),
}));

/** Whether the card is shown for `chatKey`. */
export function isActivityCardOpen(
  state: Pick<ActivityCardState, 'hiddenChats'>,
  chatKey: string | null,
): boolean {
  return chatKey !== null && state.hiddenChats[chatKey] !== true;
}

interface CardHostLayout {
  readonly groups: Readonly<
    Record<
      string,
      {
        readonly tabs: readonly {
          readonly panelId: string;
          readonly kind: string;
          readonly instance?: Readonly<Record<string, string>>;
        }[];
        readonly activePanelId: string | null;
        /** Present while the group is collapsed to its icon bar. */
        readonly collapsed?: unknown;
      }
    >
  >;
  readonly maximizedGroupId: string | null;
}

/** The chat panel that hosts a worktree's card, and where it sits. */
export interface ActivityCardHost {
  readonly groupId: string;
  readonly panelId: string;
  readonly chatTabId: string;
}

/**
 * Which chat hosts the card: the last focused chat while it is still its
 * group's shown tab and the group is on screen (not collapsed, not behind
 * another group's maximize), else the main chat group's shown chat. `null`
 * when neither shows a chat. One host per layout, so a split never runs a copy of
 * the card per chat.
 */
export function activityCardHost(
  layout: CardHostLayout | undefined,
  focusedPanelId: string | undefined,
): ActivityCardHost | null {
  if (layout === undefined) return null;
  const shownChat = (groupId: string): ActivityCardHost | null => {
    const group = layout.groups[groupId];
    const offScreen =
      group?.collapsed !== undefined ||
      (layout.maximizedGroupId !== null && layout.maximizedGroupId !== groupId);
    if (offScreen) return null;
    const tab = group?.tabs.find(
      (each) => each.panelId === group.activePanelId,
    );
    const chatTabId =
      tab?.kind === 'chat' ? tab.instance?.chatTabId : undefined;
    return tab !== undefined && chatTabId !== undefined
      ? { groupId, panelId: tab.panelId, chatTabId }
      : null;
  };
  if (focusedPanelId !== undefined) {
    const focusedGroupId = Object.keys(layout.groups).find(
      (groupId) => layout.groups[groupId]?.activePanelId === focusedPanelId,
    );
    const focused =
      focusedGroupId === undefined ? null : shownChat(focusedGroupId);
    if (focused !== null) return focused;
  }
  return shownChat(DEFAULT_CHAT_GROUP_ID);
}
