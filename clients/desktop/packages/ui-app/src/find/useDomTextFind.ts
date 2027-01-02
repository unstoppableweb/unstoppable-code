'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createDomSearchExecutor } from '@canopy/ui-shared/lib/dom-search-highlight';
import {
  EMPTY_FIND_CONTROLLER_STATE,
  useSurfaceFindStore,
  type FindController,
} from './surface-find-store';
import { useFindSurfaceShown } from './useFindSurfaceShown';

export const DOM_TEXT_FIND_DEBOUNCE_MS = 150;
export const DOM_TEXT_FIND_MIN_LENGTH = 2;

export type DomTextFindMode = 'chat' | 'plan';

export interface DomTextFindOptions<Mode extends DomTextFindMode> {
  mode: Mode;
  enabled: boolean;
  scopeKey: string;
  title: string;
  rootRef: RefObject<HTMLElement | null>;
  contentSelector?: string;
  visibleOnly?: boolean;
}

export interface DomTextFindSurfaceProps<Mode extends DomTextFindMode> {
  'data-find-surface'?: Mode;
  'data-find-scope'?: string;
  tabIndex?: -1;
}

export interface DomTextFind<Mode extends DomTextFindMode> {
  surfaceProps: DomTextFindSurfaceProps<Mode>;
  highlightStyle: string;
}

export function useDomTextFind<Mode extends DomTextFindMode>({
  mode,
  enabled,
  scopeKey,
  title,
  rootRef,
  contentSelector,
  visibleOnly = false,
}: DomTextFindOptions<Mode>): DomTextFind<Mode> {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const names = useMemo(
    () => ({
      matches: `${mode}-find-matches-${id}`,
      active: `${mode}-find-active-${id}`,
      visibleOnly,
    }),
    [id, mode, visibleOnly],
  );
  const titleRef = useRef(title);
  titleRef.current = title;
  const shown = useFindSurfaceShown();
  const registered = enabled && shown;
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    const anchor = rootRef.current;
    if (!registered || !anchor) return undefined;
    const content = (): HTMLElement =>
      (contentSelector === undefined
        ? null
        : anchor.querySelector<HTMLElement>(contentSelector)) ?? anchor;
    const executor = createDomSearchExecutor(content, content, names);
    const store = useSurfaceFindStore.getState();
    let query = '';
    let index = 0;
    let count = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frame = 0;

    let observer: MutationObserver | null = null;
    const watch = (): void => {
      if (observer !== null) return;
      observer = new MutationObserver((records) => {
        if (query.length < DOM_TEXT_FIND_MIN_LENGTH || timer !== null) return;
        const target = content();
        const touchesContent = records.some(
          (record) =>
            target.contains(record.target) || record.target.contains(target),
        );
        if (!touchesContent) return;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => search(true));
      });
      observer.observe(anchor, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    };
    const unwatch = (): void => {
      observer?.disconnect();
      observer = null;
      cancelAnimationFrame(frame);
    };
    const report = (): void => {
      store.updateControllerState(
        mode,
        scopeKey,
        count === 0
          ? EMPTY_FIND_CONTROLLER_STATE
          : { currentIndex: index, totalCount: count, error: null },
      );
    };
    const clearTimer = (): void => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    };
    const search = (keepIndex: boolean): void => {
      clearTimer();
      if (query.length < DOM_TEXT_FIND_MIN_LENGTH) {
        unwatch();
        executor.clearHighlights();
        count = 0;
        index = 0;
        report();
        return;
      }
      setSearched(true);
      watch();
      count = executor.findMatches(query);
      index = count > 0 && keepIndex && index < count ? index : 0;
      if (count > 0) {
        executor.setActiveMatch(index);
        if (!keepIndex) executor.scrollToMatch(index);
      }
      report();
    };
    const step = (delta: number): void => {
      if (timer !== null) {
        search(false);
        return;
      }
      if (count === 0) return;
      index = (index + delta + count) % count;
      executor.setActiveMatch(index);
      executor.scrollToMatch(index);
      report();
    };
    const controller: FindController = {
      mode,
      scopeKey,
      title: titleRef.current,
      anchor,
      setQuery: (next): void => {
        if (next === query) return;
        query = next;
        index = 0;
        clearTimer();
        timer = setTimeout(() => search(false), DOM_TEXT_FIND_DEBOUNCE_MS);
      },
      next: (): void => step(1),
      previous: (): void => step(-1),
      close: (): void => {
        clearTimer();
        unwatch();
        query = '';
        count = 0;
        index = 0;
        executor.clearHighlights();
        report();
      },
    };
    store.registerController(controller);
    return (): void => {
      unwatch();
      clearTimer();
      executor.clearHighlights();
      useSurfaceFindStore.getState().unregisterController(controller);
    };
  }, [contentSelector, mode, names, registered, rootRef, scopeKey]);

  useEffect(() => {
    if (!registered) return;
    useSurfaceFindStore.getState().setControllerTitle(mode, scopeKey, title);
  }, [mode, registered, scopeKey, title]);

  return {
    surfaceProps: enabled
      ? {
          'data-find-surface': mode,
          'data-find-scope': scopeKey,
          tabIndex: -1,
        }
      : {},
    highlightStyle: searched
      ? `::highlight(${names.matches}) { background-color: color-mix(in srgb, var(--fg-warning) 35%, transparent); color: inherit; } ::highlight(${names.active}) { background-color: color-mix(in srgb, var(--fg-warning) 65%, transparent); }`
      : '',
  };
}
