'use client';

import { createContext, useContext } from 'react';
import type { SidebarSectionsStore } from '@canopy/app-state';
import type { SidebarStore } from './sidebar-store';
import type { WebSidebarNavLayoutStore } from './web-sidebar-nav-layout';

export const SidebarStoreContext = createContext<SidebarStore | null>(null);

export const SidebarNavigateHrefContext = createContext<
  ((href: string) => void) | undefined
>(undefined);

export const SidebarSectionsContext = createContext<
  SidebarSectionsStore | undefined
>(undefined);

export function useSidebarSectionsStore(): SidebarSectionsStore | undefined {
  return useContext(SidebarSectionsContext);
}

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
