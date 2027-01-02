'use client';

import { useEffect, useRef, type RefObject } from 'react';
import type { TerminalInstanceEntry } from '../code/terminal/terminal-instances';
import {
  EMPTY_FIND_CONTROLLER_STATE,
  findControllerKey,
  useSurfaceFindStore,
  type FindController,
} from './surface-find-store';
import { useFindSurfaceShown } from './useFindSurfaceShown';

export const TERMINAL_FIND_DEBOUNCE_MS = 150;
export const TERMINAL_FIND_MIN_LENGTH = 2;

export interface TerminalFindEntry {
  term: Pick<TerminalInstanceEntry['term'], 'clearSelection'>;
  search: Pick<
    TerminalInstanceEntry['search'],
    'clearDecorations' | 'findNext' | 'findPrevious' | 'onDidChangeResults'
  >;
  findShortcutClaimed: boolean;
  disposed: boolean;
}

export type TerminalFindDecorations = NonNullable<
  Parameters<TerminalFindEntry['search']['findNext']>[1]
>['decorations'];

export interface TerminalFindOptions {
  enabled: boolean;
  scopeKey: string;
  title: string;
  rootRef: RefObject<HTMLElement | null>;
  entryRef: RefObject<TerminalFindEntry | null>;
  decorations: TerminalFindDecorations;
}

export interface TerminalFindSurfaceProps {
  'data-find-surface'?: 'terminal';
  'data-find-scope'?: string;
  tabIndex?: -1;
}

export interface TerminalFind {
  surfaceProps: TerminalFindSurfaceProps;
  activeRef: RefObject<boolean>;
}

export function useTerminalFind({
  enabled,
  scopeKey,
  title,
  rootRef,
  entryRef,
  decorations,
}: TerminalFindOptions): TerminalFind {
  const titleRef = useRef(title);
  titleRef.current = title;
  const decorationsRef = useRef(decorations);
  decorationsRef.current = decorations;
  const activeRef = useRef(false);
  const shown = useFindSurfaceShown();
  const registered = enabled && shown;

  useEffect(() => {
    const anchor = rootRef.current;
    const entry = entryRef.current;
    if (!registered || !anchor || !entry) return undefined;
    const store = useSurfaceFindStore.getState();
    let query = '';
    let rawCount = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    entry.findShortcutClaimed = true;

    const live = (): boolean => entryRef.current === entry && !entry.disposed;
    const reportEmpty = (): void => {
      store.updateControllerState(
        'terminal',
        scopeKey,
        EMPTY_FIND_CONTROLLER_STATE,
      );
    };
    const clearTimer = (): void => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    };
    const clear = (): void => {
      clearTimer();
      const searched = activeRef.current;
      activeRef.current = false;
      if (live()) {
        entry.search.clearDecorations();
        if (searched) entry.term.clearSelection();
      }
      rawCount = 0;
      reportEmpty();
    };
    const search = (): void => {
      clearTimer();
      if (!live() || query.trim().length < TERMINAL_FIND_MIN_LENGTH) {
        clear();
        return;
      }
      activeRef.current = true;
      entry.search.findNext(query, {
        incremental: true,
        decorations: decorationsRef.current,
      });
    };
    const step = (direction: 'next' | 'previous'): void => {
      if (timer !== null) {
        search();
        return;
      }
      if (!live()) {
        clear();
        return;
      }
      if (query.trim().length < TERMINAL_FIND_MIN_LENGTH || rawCount === 0) {
        return;
      }
      const options = { decorations: decorationsRef.current };
      if (direction === 'next') {
        entry.search.findNext(query, options);
      } else {
        entry.search.findPrevious(query, options);
      }
    };

    const results = entry.search.onDidChangeResults(
      ({ resultIndex, resultCount }) => {
        if (!live()) return;
        rawCount = resultCount;
        store.updateControllerState('terminal', scopeKey, {
          currentIndex: Math.max(0, resultIndex),
          totalCount: Math.max(0, resultCount),
          error: null,
        });
      },
    );

    const controller: FindController = {
      mode: 'terminal',
      scopeKey,
      title: titleRef.current,
      anchor,
      setQuery: (next): void => {
        if (next === query) return;
        query = next;
        if (query.trim().length < TERMINAL_FIND_MIN_LENGTH) {
          clear();
          return;
        }
        clearTimer();
        timer = setTimeout(search, TERMINAL_FIND_DEBOUNCE_MS);
      },
      next: (): void => step('next'),
      previous: (): void => step('previous'),
      close: (): void => {
        query = '';
        clear();
      },
    };
    store.registerController(controller);
    return (): void => {
      const current = useSurfaceFindStore.getState();
      if (
        current.controllers[findControllerKey('terminal', scopeKey)]
          ?.controller !== controller
      ) {
        clearTimer();
        results.dispose();
        return;
      }
      clear();
      results.dispose();
      entry.findShortcutClaimed = false;
      current.unregisterController(controller);
    };
  }, [entryRef, registered, rootRef, scopeKey]);

  useEffect(() => {
    if (!registered) return;
    useSurfaceFindStore
      .getState()
      .setControllerTitle('terminal', scopeKey, title);
  }, [registered, scopeKey, title]);

  return {
    surfaceProps: enabled
      ? {
          'data-find-surface': 'terminal',
          'data-find-scope': scopeKey,
          tabIndex: -1,
        }
      : {},
    activeRef,
  };
}
