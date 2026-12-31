'use client';

import { createContext, useContext, useRef, useState } from 'react';
import type { SidebarSectionsStore } from '@canopy/app-state';

const PROJECT_PAGE_SIZE = 10;

/** Where each sidebar list's page is remembered. A `Map` qualifies. */
export interface SidebarListMemory {
  get(key: string): number | undefined;
  set(key: string, limit: number): unknown;
}

/**
 * Remembers how far each sidebar list was opened up, for a host whose sidebar
 * unmounts while the app stays on screen (the web's phone drawer closes on
 * every navigation). `SidebarSurface` provides its sections store's pages
 * here, so the paging lives with the rest of the rail's layout; without a
 * provider, a list starts collapsed to its first page on every mount. A
 * project list stores the page it reached under its own key and its Personal
 * or organization scope; the Chats section stores 1 while it shows every
 * chat.
 */
export const SidebarListMemoryContext = createContext<SidebarListMemory | null>(
  null,
);

/** The sections store's project pages, as list memory. */
export function sidebarSectionsListMemory(
  store: SidebarSectionsStore,
): SidebarListMemory {
  return {
    get: (key) => store.getState().pages[key],
    set: (key, limit) => {
      store.setPage(key, limit);
    },
  };
}

/** Limits mounted project rows without changing their order or stored visibility. */
export function useProjectListPagination<T>(
  projects: readonly T[],
  getId: (project: T) => string,
  retainedIds: readonly (string | null | undefined)[],
  scopeKey: string,
  enabled = true,
  /** Tells two lists in one sidebar apart in the host's memory. */
  memoryKey = 'projects',
): {
  projects: readonly T[];
  remainingCount: number;
  expanded: boolean;
  showMore: () => void;
  showLess: () => void;
} {
  // Each scope (a Personal or organization context, and a view of it) keeps
  // the page it reached. The host's memory outlives this component; without
  // one, this component's own map still keeps each scope's page while it is
  // mounted, so switching away and back returns to it.
  const hostMemory = useContext(SidebarListMemoryContext);
  const localMemory = useRef<SidebarListMemory>(new Map<string, number>());
  const memory = hostMemory ?? localMemory.current;
  const savedLimit = (scope: string): number =>
    memory.get(`${memoryKey}:${scope}`) ?? PROJECT_PAGE_SIZE;
  const remember = (scope: string, limit: number): void => {
    memory.set(`${memoryKey}:${scope}`, limit);
  };
  const [page, setPage] = useState(() => ({
    scopeKey,
    limit: savedLimit(scopeKey),
  }));
  // Switch before children render in another scope: it opens at its own
  // saved page (the first page until it was paged), never at the page the
  // previous scope reached, so a selection elsewhere does not expand the
  // intervening hundreds of projects.
  if (page.scopeKey !== scopeKey) {
    setPage({ scopeKey, limit: savedLimit(scopeKey) });
  }
  const limit = page.scopeKey === scopeKey ? page.limit : savedLimit(scopeKey);
  const visible = enabled
    ? projects.filter(
        (project, index) =>
          index < limit || retainedIds.includes(getId(project)),
      )
    : projects;
  return {
    projects: visible,
    remainingCount: projects.length - visible.length,
    expanded:
      enabled &&
      limit > PROJECT_PAGE_SIZE &&
      projects.length > PROJECT_PAGE_SIZE,
    showMore: (): void => {
      let nextLimit = limit;
      let added = 0;
      while (nextLimit < projects.length && added < PROJECT_PAGE_SIZE) {
        // Retained rows are already visible and do not consume this batch.
        if (!retainedIds.includes(getId(projects[nextLimit]))) added++;
        nextLimit++;
      }
      remember(scopeKey, nextLimit);
      setPage({ scopeKey, limit: nextLimit });
    },
    showLess: (): void => {
      remember(scopeKey, PROJECT_PAGE_SIZE);
      setPage({ scopeKey, limit: PROJECT_PAGE_SIZE });
    },
  };
}
