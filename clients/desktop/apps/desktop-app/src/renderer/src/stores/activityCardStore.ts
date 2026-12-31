import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';

export const ACTIVITY_CARD_ELEMENT_ID = 'worktree-activity-card';

/**
 * Whether the person showed or hid the card: one choice for every chat and
 * task on this device, since Activity is the same in every chat of a task.
 * A renderer-only UI choice, like the other `canopy.*` keys. Chats with a
 * paired computer share it too: it names no chat, so it needs no exemption.
 */
export const ACTIVITY_CARD_VISIBLE_STORAGE_KEY = 'canopy.activityCard.visible';

/**
 * Retired choices, dropped on load: the per-chat show/hide (it can't tell
 * "never toggled" from "shown again"), where Activity showed (the card or a
 * Side Panel tab, now always the card), and sections hidden from the card
 * (sections can no longer be hidden).
 */
const RETIRED_STORAGE_KEYS = [
  'canopy.activityCard.hiddenChats',
  'canopy.activity.placement',
  'canopy.activityCard.hiddenSections',
] as const;

/**
 * The Activity section order of Work chats on this device. A Work
 * workspace has no project row that keeps an order, so it lives here.
 */
export const WORK_ACTIVITY_SECTION_ORDER_STORAGE_KEY =
  'canopy.activity.workSectionOrder';

type CardChoice = 'shown' | 'hidden';

/**
 * Runs `run` on local storage, or gives `fallback` when storage is
 * unavailable, full, or holds a value that doesn't parse. A choice that
 * can't be saved still holds for this session.
 */
function withStorage<T>(run: (storage: Storage) => T, fallback: T): T {
  try {
    return run(window.localStorage);
  } catch (error) {
    // Storage blocked, full or corrupt: recorded, then the default applies.
    reportClientAppError(error);
    return fallback;
  }
}

function writeString(storageKey: string, value: string): void {
  withStorage((storage) => storage.setItem(storageKey, value), undefined);
}

function readStringList(storageKey: string): readonly string[] {
  return withStorage((storage) => {
    const raw = storage.getItem(storageKey);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string')
      : [];
  }, []);
}

function readCardChoice(): CardChoice | null {
  const raw = withStorage((storage) => {
    for (const key of RETIRED_STORAGE_KEYS) storage.removeItem(key);
    return storage.getItem(ACTIVITY_CARD_VISIBLE_STORAGE_KEY);
  }, null);
  return raw === 'shown' || raw === 'hidden' ? raw : null;
}

interface ActivityCardState {
  /**
   * The person's last show or hide, or `null` before they made one. Until
   * then the card shows only where it fits beside the chat, never floating
   * over it.
   */
  readonly cardChoice: CardChoice | null;
  /**
   * Worktrees whose card shows for this session without a saved choice:
   * something revealed it for the person (a workflow run starting) rather
   * than them asking. Only that task's chats show it.
   */
  readonly revealedWorktrees: ReadonlySet<string>;
  /** Whether the hosting chat has room for the card beside its column. */
  readonly cardFitsBeside: boolean;
  /**
   * The chat panel that last had focus, by worktree panel key. The card
   * follows it, and stays with it while focus moves to a non-chat panel.
   * Kept for this session only.
   */
  readonly focusedChatPanels: Readonly<Record<string, string>>;
  /** Work chats' section order on this device; empty before a reorder. */
  readonly workSectionOrder: readonly string[];
  readonly setWorkSectionOrder: (order: readonly string[]) => void;
  readonly setCardShown: (shown: boolean) => void;
  /** Shows `worktreeKey`'s card for this session without saving a choice. */
  readonly revealForSession: (worktreeKey: string) => void;
  readonly setCardFitsBeside: (fits: boolean) => void;
  readonly setFocusedChatPanel: (worktreeKey: string, panelId: string) => void;
}

export const useActivityCardStore = create<ActivityCardState>((set) => ({
  cardChoice: readCardChoice(),
  revealedWorktrees: new Set(),
  // Unknown until the hosting chat measures, which it does before paint.
  cardFitsBeside: false,
  focusedChatPanels: {},
  workSectionOrder: readStringList(WORK_ACTIVITY_SECTION_ORDER_STORAGE_KEY),
  setWorkSectionOrder: (order): void => {
    writeString(WORK_ACTIVITY_SECTION_ORDER_STORAGE_KEY, JSON.stringify(order));
    set({ workSectionOrder: [...order] });
  },
  setCardShown: (shown): void => {
    const cardChoice: CardChoice = shown ? 'shown' : 'hidden';
    writeString(ACTIVITY_CARD_VISIBLE_STORAGE_KEY, cardChoice);
    set({ cardChoice, revealedWorktrees: new Set() });
  },
  revealForSession: (worktreeKey): void =>
    set((state) =>
      state.revealedWorktrees.has(worktreeKey)
        ? state
        : {
            revealedWorktrees: new Set([
              ...state.revealedWorktrees,
              worktreeKey,
            ]),
          },
    ),
  setCardFitsBeside: (fits): void =>
    set((state) =>
      state.cardFitsBeside === fits ? state : { cardFitsBeside: fits },
    ),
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

/**
 * Whether `worktreeKey`'s card shows, wherever Activity is the card. A run's
 * reveal wins over a saved "hidden" on purpose: the person started the run
 * and wants to see it, and their next show or hide ends the reveal.
 */
export function isActivityCardOpen(
  state: Pick<
    ActivityCardState,
    'cardChoice' | 'revealedWorktrees' | 'cardFitsBeside'
  >,
  worktreeKey: string | null,
): boolean {
  if (worktreeKey !== null && state.revealedWorktrees.has(worktreeKey)) {
    return true;
  }
  return state.cardChoice === null
    ? state.cardFitsBeside
    : state.cardChoice === 'shown';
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
