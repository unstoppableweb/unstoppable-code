'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  PreviewSearchControlled,
  PreviewSearchState,
} from '../code/file/FilePreviewSearch';
import { useSurfaceFindStore, type FindController } from './surface-find-store';
import { useFindSurfaceShown } from './useFindSurfaceShown';

export const EMPTY_PREVIEW_SEARCH_STATE: PreviewSearchState = {
  enabled: false,
  open: false,
  queryPresent: false,
  currentIndex: 0,
  totalCount: 0,
};

export function findFileTitle(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export interface FilePreviewFindOptions {
  enabled: boolean;
  scopeKey: string;
  title: string;
  rootRef: RefObject<HTMLElement | null>;
}

export interface FilePreviewFindSurfaceProps {
  'data-find-surface': 'file';
  'data-find-scope': string;
  tabIndex: -1;
}

export interface FilePreviewFindViewerProps {
  previewSearchPresentation: 'headless';
  previewSearchControlled: PreviewSearchControlled;
  onPreviewSearchStateChange: (state: PreviewSearchState) => void;
  onPreviewSearchRequest: (operation: 'open' | 'close') => void;
}

export interface FilePreviewFind {
  state: PreviewSearchState;
  open: boolean;
  surfaceProps: FilePreviewFindSurfaceProps;
  viewerProps: FilePreviewFindViewerProps;
  openBar: () => void;
  closeBar: () => void;
}

export function useFilePreviewFindController({
  enabled,
  scopeKey,
  title,
  rootRef,
}: FilePreviewFindOptions): FilePreviewFind {
  const [state, setState] = useState(EMPTY_PREVIEW_SEARCH_STATE);
  const [find, setFind] = useState({ query: '', index: 0 });
  const open = useSurfaceFindStore(
    (s) => s.open && s.mode === 'file' && s.activeScope.file === scopeKey,
  );
  const controlled = useMemo(
    () => ({ open, query: find.query, index: find.index }),
    [find.index, find.query, open],
  );
  const totalCountRef = useRef(state.totalCount);
  totalCountRef.current = state.totalCount;
  const titleRef = useRef(title);
  titleRef.current = title;
  const shown = useFindSurfaceShown();
  const searchable = enabled && state.enabled && shown;

  useEffect(() => {
    if (!searchable) return;
    useSurfaceFindStore.getState().setControllerTitle('file', scopeKey, title);
  }, [searchable, scopeKey, title]);

  useEffect(() => {
    const anchor = rootRef.current;
    if (!searchable || !anchor) return undefined;
    const step = (delta: number): void =>
      setFind((previous) => {
        const total = totalCountRef.current;
        if (total === 0) return previous;
        const shown = previous.index < total ? previous.index : 0;
        return { ...previous, index: (shown + delta + total) % total };
      });
    const controller: FindController = {
      mode: 'file',
      scopeKey,
      title: titleRef.current,
      anchor,
      setQuery: (query): void => setFind({ query, index: 0 }),
      next: (): void => step(1),
      previous: (): void => step(-1),
      close: (): void => setFind({ query: '', index: 0 }),
    };
    useSurfaceFindStore.getState().registerController(controller);
    return (): void => {
      useSurfaceFindStore.getState().unregisterController(controller);
    };
  }, [rootRef, scopeKey, searchable]);

  const { currentIndex, totalCount } = state;
  useEffect(() => {
    if (!searchable) return;
    useSurfaceFindStore.getState().updateControllerState('file', scopeKey, {
      currentIndex: currentIndex < totalCount ? currentIndex : 0,
      totalCount,
      error: null,
    });
  }, [currentIndex, scopeKey, searchable, totalCount]);

  const openBar = useCallback((): void => {
    useSurfaceFindStore
      .getState()
      .openFor('file', scopeKey, rootRef.current?.ownerDocument.activeElement);
  }, [rootRef, scopeKey]);
  const closeBar = useCallback((): void => {
    const store = useSurfaceFindStore.getState();
    if (
      store.open &&
      store.mode === 'file' &&
      store.activeScope.file === scopeKey
    ) {
      store.close();
    }
  }, [scopeKey]);
  const onPreviewSearchRequest = useCallback(
    (operation: 'open' | 'close'): void => {
      if (operation === 'open') openBar();
      else closeBar();
    },
    [closeBar, openBar],
  );
  const viewerProps = useMemo(
    (): FilePreviewFindViewerProps => ({
      previewSearchPresentation: 'headless',
      previewSearchControlled: controlled,
      onPreviewSearchStateChange: setState,
      onPreviewSearchRequest,
    }),
    [controlled, onPreviewSearchRequest],
  );

  return {
    state,
    open,
    surfaceProps: {
      'data-find-surface': 'file',
      'data-find-scope': scopeKey,
      tabIndex: -1,
    },
    viewerProps,
    openBar,
    closeBar,
  };
}
