'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import { prefersReducedMotion } from '../lib/reduced-motion';
import type { compiler, RuleType } from 'markdown-to-jsx';
import type { MarkdownProps, prepareMarkdownRender } from './markdown-render';

const SmoothStreamingContext = createContext(false);

export function SmoothStreamingProvider({
  value,
  children,
}: {
  readonly value: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  useEffect(() => {
    if (value) void preloadSmoothMarkdown();
  }, [value]);
  return (
    <SmoothStreamingContext.Provider value={value}>
      {children}
    </SmoothStreamingContext.Provider>
  );
}

export function useSmoothStreaming(): boolean {
  return useContext(SmoothStreamingContext) && !prefersReducedMotion();
}

interface TextDrawing {
  readonly begin: () => () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly pending: () => boolean;
}

function createTextDrawing(): TextDrawing {
  let count = 0;
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    begin: () => {
      count += 1;
      if (count === 1) emit();
      let ended = false;
      return (): void => {
        if (ended) return;
        ended = true;
        count -= 1;
        if (count === 0) emit();
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    pending: () => count > 0,
  };
}

const TextDrawingContext = createContext<TextDrawing | null>(null);

export function TurnTextDrawingScope({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const [drawing] = useState(createTextDrawing);
  return (
    <TextDrawingContext.Provider value={drawing}>
      {children}
    </TextDrawingContext.Provider>
  );
}

export function useTextDrawingReport(): (drawing: boolean) => void {
  const scope = useContext(TextDrawingContext);
  const end = useRef<(() => void) | null>(null);
  useEffect(
    () => (): void => {
      end.current?.();
      end.current = null;
    },
    [scope],
  );
  return useCallback(
    (drawing: boolean): void => {
      if (scope === null) return;
      if (drawing && end.current === null) {
        end.current = scope.begin();
      } else if (!drawing && end.current !== null) {
        end.current();
        end.current = null;
      }
    },
    [scope],
  );
}

const noDrawingToFollow = (): (() => void) => (): void => undefined;
const notDrawing = (): boolean => false;

export function useTurnTextDrawing(): boolean {
  const scope = useContext(TextDrawingContext);
  return useSyncExternalStore(
    scope?.subscribe ?? noDrawingToFollow,
    scope?.pending ?? notDrawing,
    notDrawing,
  );
}

const TRANSCRIPT_OPENING_MS = 300;

interface OpeningTranscript {
  readonly id: string;
  readonly opened: { id: string | null };
}

const OpeningTranscriptContext = createContext<OpeningTranscript | null>(null);

export function StreamingTranscript({
  id,
  hasContent,
  children,
}: {
  readonly id: string;
  readonly hasContent: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const [opened] = useState<OpeningTranscript['opened']>(() => ({ id: null }));
  useEffect(() => {
    if (!hasContent) return;
    const timer = window.setTimeout(() => {
      opened.id = id;
    }, TRANSCRIPT_OPENING_MS);
    return (): void => window.clearTimeout(timer);
  }, [hasContent, id, opened]);
  const opening = useMemo(() => ({ id, opened }), [id, opened]);
  return (
    <OpeningTranscriptContext.Provider value={opening}>
      {children}
    </OpeningTranscriptContext.Provider>
  );
}

export function useMountedInOpeningTranscript(): boolean {
  const opening = useContext(OpeningTranscriptContext);
  const [mountedOpening] = useState(
    () => opening !== null && opening.opened.id !== opening.id,
  );
  return mountedOpening;
}

export interface SmoothMarkdownTools {
  readonly compiler: typeof compiler;
  readonly prepareMarkdownRender: typeof prepareMarkdownRender;
  readonly textRule: typeof RuleType.text;
}

type SmoothMarkdownComponent = (
  props: MarkdownProps & {
    readonly tools: SmoothMarkdownTools;
    readonly alreadyOnScreen: boolean;
  },
) => JSX.Element;

let smoothMarkdown: SmoothMarkdownComponent | null = null;
let smoothMarkdownLoad: Promise<void> | null = null;

export function preloadSmoothMarkdown(): Promise<void> {
  smoothMarkdownLoad ??= import('./MarkdownSmooth').then((module) => {
    smoothMarkdown = module.SmoothMarkdown;
  });
  return smoothMarkdownLoad;
}

export function loadedSmoothMarkdown(): SmoothMarkdownComponent | null {
  return smoothMarkdown;
}
