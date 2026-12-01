'use client';

import { createContext, useContext } from 'react';
import type { SidebarStore } from './sidebar-store';

export const SidebarStoreContext = createContext<SidebarStore | null>(null);

/**
 * Client-side navigation for the rail's anchors, supplied by the provider
 * that owns the app router. Absent (a surface without the signed-in rail),
 * anchors navigate natively.
 */
export const SidebarNavigateHrefContext = createContext<
  ((href: string) => void) | undefined
>(undefined);

export function useSidebarStore(): SidebarStore {
  const store = useContext(SidebarStoreContext);
  if (store === null) {
    throw new Error('Sidebar hooks require SidebarDataProvider.');
  }
  return store;
}
