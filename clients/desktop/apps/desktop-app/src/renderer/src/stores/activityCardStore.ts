import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';

export const ACTIVITY_CARD_ELEMENT_ID = 'worktree-activity-card';

export const ACTIVITY_CARD_VISIBLE_STORAGE_KEY = 'canopy.activityCard.visible';

const RETIRED_STORAGE_KEYS = [
  'canopy.activityCard.hiddenChats',
  'canopy.activity.placement',
  'canopy.activityCard.hiddenSections',
] as const;

export const WORK_ACTIVITY_SECTION_ORDER_STORAGE_KEY =
  'canopy.activity.workSectionOrder';

type CardChoice = 'shown' | 'hidden';

function withStorage<T>(run: (storage: Storage) => T, fallback: T): T {
  try {
    return run(window.localStorage);
  } catch (error) {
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
  readonly cardChoice: CardChoice | null;
  readonly revealedWorktrees: ReadonlySet<string>;
  readonly cardFitsBeside: boolean;
  readonly focusedChatPanels: Readonly<Record<string, string>>;
  readonly workSectionOrder: readonly string[];
  readonly setWorkSectionOrder: (order: readonly string[]) => void;
  readonly setCardShown: (shown: boolean) => void;
  readonly revealForSession: (worktreeKey: string) => void;
  readonly setCardFitsBeside: (fits: boolean) => void;
  readonly setFocusedChatPanel: (worktreeKey: string, panelId: string) => void;
}

export const useActivityCardStore = create<ActivityCardState>((set) => ({
  cardChoice: readCardChoice(),
  revealedWorktrees: new Set(),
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
        readonly collapsed?: unknown;
      }
    >
  >;
  readonly maximizedGroupId: string | null;
}

export interface ActivityCardHost {
  readonly groupId: string;
  readonly panelId: string;
  readonly chatTabId: string;
}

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
