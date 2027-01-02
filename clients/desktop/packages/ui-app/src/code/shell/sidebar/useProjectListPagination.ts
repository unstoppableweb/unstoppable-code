'use client';

import { createContext, useContext, useRef, useState } from 'react';
import type { SidebarSectionsStore } from '@canopy/app-state';

const PROJECT_PAGE_SIZE = 10;

export interface SidebarListMemory {
  get(key: string): number | undefined;
  set(key: string, limit: number): unknown;
}

export const SidebarListMemoryContext = createContext<SidebarListMemory | null>(
  null,
);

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

export function useProjectListPagination<T>(
  projects: readonly T[],
  getId: (project: T) => string,
  retainedIds: readonly (string | null | undefined)[],
  scopeKey: string,
  enabled = true,
  memoryKey = 'projects',
): {
  projects: readonly T[];
  remainingCount: number;
  expanded: boolean;
  showMore: () => void;
  showLess: () => void;
} {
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
