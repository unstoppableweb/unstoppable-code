'use client';

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { DiagramSearchHandle } from './diagram-search-handle';
import {
  EMPTY_FIND_CONTROLLER_STATE,
  useSurfaceFindStore,
  type FindController,
} from './surface-find-store';
import { useFindSurfaceShown } from './useFindSurfaceShown';

export const DIAGRAM_FIND_DEBOUNCE_MS = 150;
export const DIAGRAM_FIND_MIN_LENGTH = 2;

export interface DiagramFindOptions {
  enabled: boolean;
  scopeKey: string;
  title: string;
  rootRef: RefObject<HTMLElement | null>;
  handleRef: RefObject<DiagramSearchHandle | null>;
}

export interface DiagramFindSurfaceProps {
  'data-find-surface'?: 'diagram';
  'data-find-scope'?: string;
  tabIndex?: -1;
}

export interface DiagramFind {
  surfaceProps: DiagramFindSurfaceProps;
  refresh: () => void;
}

const noop = (): void => {};

export function useDiagramFind({
  enabled,
  scopeKey,
  title,
  rootRef,
  handleRef,
}: DiagramFindOptions): DiagramFind {
  const titleRef = useRef(title);
  titleRef.current = title;
  const refreshRef = useRef<() => void>(noop);
  const refresh = useCallback((): void => refreshRef.current(), []);
  const shown = useFindSurfaceShown();
  const registered = enabled && shown;

  useEffect(() => {
    const anchor = rootRef.current;
    if (!registered || !anchor) return undefined;
    const store = useSurfaceFindStore.getState();
    let query = '';
    let matches: string[] = [];
    let index = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const report = (): void => {
      store.updateControllerState(
        'diagram',
        scopeKey,
        matches.length === 0
          ? EMPTY_FIND_CONTROLLER_STATE
          : { currentIndex: index, totalCount: matches.length, error: null },
      );
    };
    const clearTimer = (): void => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    };
    const clearHandle = (): void => handleRef.current?.clear();
    const reveal = (): void => {
      const nodeId = matches[index];
      if (nodeId !== undefined) handleRef.current?.reveal(nodeId);
    };
    let searched: DiagramSearchHandle | null = null;
    const search = (keepActive: boolean): void => {
      clearTimer();
      if (query.trim().length < DIAGRAM_FIND_MIN_LENGTH) {
        clearHandle();
        matches = [];
        index = 0;
        report();
        return;
      }
      const handle = handleRef.current;
      const active =
        keepActive && handle === searched ? matches[index] : undefined;
      searched = handle;
      matches = handle?.search(query) ?? [];
      index = active === undefined ? 0 : Math.max(0, matches.indexOf(active));
      reveal();
      report();
    };
    const step = (delta: number): void => {
      if (timer !== null) {
        search(false);
        return;
      }
      if (matches.length === 0) return;
      index = (index + delta + matches.length) % matches.length;
      reveal();
      report();
    };
    const controller: FindController = {
      mode: 'diagram',
      scopeKey,
      title: titleRef.current,
      anchor,
      setQuery: (next): void => {
        if (next === query) return;
        query = next;
        index = 0;
        clearTimer();
        timer = setTimeout(() => search(false), DIAGRAM_FIND_DEBOUNCE_MS);
      },
      next: (): void => step(1),
      previous: (): void => step(-1),
      close: (): void => {
        clearTimer();
        query = '';
        matches = [];
        index = 0;
        clearHandle();
        report();
      },
    };
    refreshRef.current = (): void => {
      if (query === '' || timer !== null) return;
      search(true);
    };
    store.registerController(controller);
    return (): void => {
      refreshRef.current = noop;
      clearTimer();
      clearHandle();
      useSurfaceFindStore.getState().unregisterController(controller);
    };
  }, [handleRef, registered, rootRef, scopeKey]);

  useEffect(() => {
    if (!registered) return;
    useSurfaceFindStore
      .getState()
      .setControllerTitle('diagram', scopeKey, title);
  }, [registered, scopeKey, title]);

  return {
    surfaceProps: enabled
      ? {
          'data-find-surface': 'diagram',
          'data-find-scope': scopeKey,
          tabIndex: -1,
        }
      : {},
    refresh,
  };
}
