import { reuseEqualValue } from '../reuse-equal-value';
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

export interface SidebarSectionsHost {
  save(patch: SidebarSectionsPatch): Promise<void>;
  onSaveError?(patch: SidebarSectionsPatch, error: unknown): void;
  keepsSaved?(patch: SidebarSectionsPatch): boolean;
}

export interface SidebarSectionsState {
  readonly confirmed: SidebarSectionsPrefs;
  readonly rendered: SidebarSectionsPrefs;
  readonly pages: Readonly<Record<string, number>>;
}

export interface SidebarSectionsStore extends StoreApi<SidebarSectionsState> {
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
  setLayout(layout: SidebarSectionLayout): Promise<boolean>;
  setPinnedChatOrder(
    contextKey: string,
    order: readonly string[],
  ): Promise<boolean>;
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
      publish(reuseEqualValue(state.getState().confirmed, prefs));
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

export function useSidebarSections<T>(
  store: SidebarSectionsStore,
  selector: (state: SidebarSectionsState) => T,
): T {
  return useStore(store, selector);
}
