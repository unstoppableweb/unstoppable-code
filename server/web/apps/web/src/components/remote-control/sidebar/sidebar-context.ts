'use client';

import { createContext, useContext } from 'react';
import type { SidebarSectionsStore } from '@canopy/app-state';
import type { SidebarStore } from './sidebar-store';
import type { WebSidebarNavLayoutStore } from './web-sidebar-nav-layout';

export const SidebarStoreContext = createContext<SidebarStore | null>(null);

/**
 * Client-side navigation for the rail's anchors, supplied by the provider
 * that owns the app router. Absent (a surface without the signed-in rail),
 * anchors navigate natively.
 */
export const SidebarNavigateHrefContext = createContext<
  ((href: string) => void) | undefined
>(undefined);

/**
 * The account's sidebar sections store (collapse, sort, hidden projects,
 * paging, section layout), above the frame so the drawer's remounts and
 * route changes keep it. Absent where no rail renders.
 */
export const SidebarSectionsContext = createContext<
  SidebarSectionsStore | undefined
>(undefined);

export function useSidebarSectionsStore(): SidebarSectionsStore | undefined {
  return useContext(SidebarSectionsContext);
}

/** The account's nav row layout (Customize sidebar); absent with no rail. */
export const SidebarNavLayoutContext = createContext<
  WebSidebarNavLayoutStore | undefined
>(undefined);

export function useSidebarNavLayoutStore():
  | WebSidebarNavLayoutStore
  | undefined {
  return useContext(SidebarNavLayoutContext);
}

export function useSidebarStore(): SidebarStore {
  const store = useContext(SidebarStoreContext);
  if (store === null) {
    throw new Error('Sidebar hooks require SidebarDataProvider.');
  }
  return store;
}
