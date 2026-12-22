import { createStore, type StoreApi } from 'zustand/vanilla';
import { useStore } from 'zustand';
import {
  applySidebarSectionsPatch,
  DEFAULT_SIDEBAR_SECTIONS_PREFS,
  sidebarProjectCollapseKey,
  sidebarSectionCollapseKey,
  type SidebarCollapseKey,
  type SidebarSectionId,
  type SidebarSectionLayout,
  type SidebarSectionSortMode,
  type SidebarSectionsPatch,
  type SidebarSectionsPrefs,
  type SidebarSortableSectionId,
} from './sidebar-sections-model';

/** Where a host keeps the sidebar's section state. */
export interface SidebarSectionsHost {
  /**
   * Persist one change. Rejecting rolls the change back (a newer change
   * still saving stays applied) and reports it to `onSaveError`.
   */
  save(patch: SidebarSectionsPatch): Promise<void>;
  /** Told about a rejected change after it rolled back. */
  onSaveError?(patch: SidebarSectionsPatch, error: unknown): void;
  /**
   * Whether the store keeps a saved change in `confirmed`. `false` for a
   * value another record owns (the host's snapshot reads it once saved), so
   * the store stops masking later changes made elsewhere. Default `true`.
   */
  keepsSaved?(patch: SidebarSectionsPatch): boolean;
}

export interface SidebarSectionsState {
  /** What the host last confirmed or reported. */
  readonly confirmed: SidebarSectionsPrefs;
  /** What the rail shows: `confirmed` with changes still saving applied. */
  readonly rendered: SidebarSectionsPrefs;
  /**
   * How far each project list was paged, keyed by list and scope. Kept
   * for the window's life, never persisted.
   */
  readonly pages: Readonly<Record<string, number>>;
}

export interface SidebarSectionsStore extends StoreApi<SidebarSectionsState> {
  /**
   * Replace what the host holds (a preference broadcast, a storage read).
   * Changes still saving stay applied on top, so a broadcast carrying the
   * old value never flips the rail back mid-save.
   */
  hydrate(prefs: SidebarSectionsPrefs): void;
  setCollapsed(key: SidebarCollapseKey, collapsed: boolean): Promise<boolean>;
  setSectionCollapsed(
    section: SidebarSectionId,
    collapsed: boolean,
  ): Promise<boolean>;
  setProjectCollapsed(
    projectLocalId: string,
    collapsed: boolean,
  ): Promise<boolean>;
  setSortMode(
    section: SidebarSortableSectionId,
    mode: SidebarSectionSortMode,
  ): Promise<boolean>;
  setProjectVisible(projectLocalId: string, visible: boolean): Promise<boolean>;
  /** The sections' order and the ones hidden, as Customize sidebar saves it. */
  setLayout(layout: SidebarSectionLayout): Promise<boolean>;
  /** Manual cross-folder order for hoisted pinned chats in a scoping context. */
  setPinnedChatOrder(
    contextKey: string,
    order: readonly string[],
  ): Promise<boolean>;
  /** The Bot ids in the order the person dragged them into (CAN-10632). */
  setBotOrder(order: readonly string[]): Promise<boolean>;
  setPage(key: string, limit: number): void;
}

interface PendingChange {
  readonly id: number;
  readonly patch: SidebarSectionsPatch;
}

function render(
  confirmed: SidebarSectionsPrefs,
  pending: readonly PendingChange[],
): SidebarSectionsPrefs {
  return pending.reduce(
    (prefs, change) => applySidebarSectionsPatch(prefs, change.patch),
    confirmed,
  );
}

/**
 * One store per window and account. Every write is optimistic and rolls back
 * when the host's save rejects, as the Projects sort choice always has.
 */
export function createSidebarSectionsStore(
  host: SidebarSectionsHost,
  initial: SidebarSectionsPrefs = DEFAULT_SIDEBAR_SECTIONS_PREFS,
): SidebarSectionsStore {
  const state = createStore<SidebarSectionsState>(() => ({
    confirmed: initial,
    rendered: initial,
    pages: {},
  }));
  let sequence = 0;
  let pending: PendingChange[] = [];

  const publish = (confirmed: SidebarSectionsPrefs): void => {
    const rendered = render(confirmed, pending);
    const current = state.getState();
    if (current.confirmed === confirmed && current.rendered === rendered)
      return;
    state.setState({ confirmed, rendered });
  };

  /**
   * Resolves `true` once saved (or already so), `false` once a failed save
   * rolled back. Never rejects: the host's `onSaveError` hears of failures.
   */
  const write = async (patch: SidebarSectionsPatch): Promise<boolean> => {
    const before = state.getState().rendered;
    if (applySidebarSectionsPatch(before, patch) === before) return true;
    const change: PendingChange = { id: ++sequence, patch };
    pending = [...pending, change];
    publish(state.getState().confirmed);
    try {
      await host.save(patch);
    } catch (error) {
      pending = pending.filter((entry) => entry.id !== change.id);
      publish(state.getState().confirmed);
      host.onSaveError?.(patch, error);
      return false;
    }
    pending = pending.filter((entry) => entry.id !== change.id);
    const confirmed = state.getState().confirmed;
    publish(
      host.keepsSaved?.(patch) === false
        ? confirmed
        : applySidebarSectionsPatch(confirmed, patch),
    );
    return true;
  };

  return {
    ...state,
    hydrate: (prefs): void => {
      publish(prefs);
    },
    setCollapsed: (key, collapsed) =>
      write({ kind: 'collapsed', key, value: collapsed }),
    setSectionCollapsed: (section, collapsed) =>
      write({
        kind: 'collapsed',
        key: sidebarSectionCollapseKey(section),
        value: collapsed,
      }),
    setProjectCollapsed: (projectLocalId, collapsed) =>
      write({
        kind: 'collapsed',
        key: sidebarProjectCollapseKey(projectLocalId),
        value: collapsed,
      }),
    setSortMode: (section, mode) =>
      write({ kind: 'sort', section, value: mode }),
    setProjectVisible: (projectLocalId, visible) =>
      write({ kind: 'project-visibility', projectLocalId, value: visible }),
    setLayout: (layout) => write({ kind: 'layout', value: layout }),
    setPinnedChatOrder: (contextKey, order) =>
      write({ kind: 'pinned-chat-order', contextKey, value: order }),
    setBotOrder: (order) => write({ kind: 'bot-order', value: order }),
    setPage: (key, limit): void => {
      const pages = state.getState().pages;
      if (pages[key] === limit) return;
      state.setState({ pages: { ...pages, [key]: limit } });
    },
  };
}

/** Reads the store's state in a component. */
export function useSidebarSections<T>(
  store: SidebarSectionsStore,
  selector: (state: SidebarSectionsState) => T,
): T {
  return useStore(store, selector);
}
