import {
  reconcileSidebarNavLayout,
  type SidebarNavLayout,
} from '@canopy/protocol/sidebar';
import { useSyncExternalStore } from 'react';
import type { WebSidebarSectionsStorage } from './web-sidebar-sections';

export interface WebSidebarNavLayoutStore {
  readonly getLayout: () => SidebarNavLayout | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly restore: () => void;
  readonly save: (layout: SidebarNavLayout) => boolean;
}

const KEY_PREFIX = 'canopy:sidebar-nav-layout:v1:';

function browserStorage(): WebSidebarSectionsStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readStored(
  key: string,
  storage: WebSidebarSectionsStorage | null,
): SidebarNavLayout | null {
  if (storage === null) return null;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const order: unknown = Reflect.get(parsed, 'order');
    const moreStartIndex: unknown = Reflect.get(parsed, 'moreStartIndex');
    if (!Array.isArray(order) || typeof moreStartIndex !== 'number')
      return null;
    return reconcileSidebarNavLayout({
      order: order.filter(
        (entry): entry is string => typeof entry === 'string',
      ),
      moreStartIndex,
    });
  } catch {
    return null;
  }
}

export function createWebSidebarNavLayoutStore(
  accountKey: string,
  storage: WebSidebarSectionsStorage | null = browserStorage(),
): WebSidebarNavLayoutStore {
  const key = `${KEY_PREFIX}${accountKey}`;
  let layout: SidebarNavLayout | null = null;
  const listeners = new Set<() => void>();
  const set = (next: SidebarNavLayout | null): void => {
    if (next === layout) return;
    layout = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getLayout: () => layout,
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    restore: () => set(readStored(key, storage)),
    save: (next) => {
      if (storage !== null) {
        try {
          storage.setItem(key, JSON.stringify(next));
        } catch {
          return false;
        }
      }
      set(next);
      return true;
    },
  };
}

const noLayout = (): null => null;
const noSubscription = (): (() => void) => (): void => {};

export function useWebSidebarNavLayout(
  store: WebSidebarNavLayoutStore | undefined,
): SidebarNavLayout | undefined {
  return (
    useSyncExternalStore(
      store?.subscribe ?? noSubscription,
      store?.getLayout ?? noLayout,
      noLayout,
    ) ?? undefined
  );
}
