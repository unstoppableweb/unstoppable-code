'use client';

import {
  createContext,
  useContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';

export type TooltipStacking = 'stack' | 'single';

export interface TooltipSettings {
  readonly stacking: TooltipStacking;
  readonly openDelay: number;
  readonly closeDelay: number;
}

export const HOST_TOOLTIP_TIMINGS = {
  openDelay: 400,
  closeDelay: 150,
} as const satisfies Partial<TooltipSettings>;

export const TOOLTIP_WARM_MS = 400;
const HANDOFF_SLIDE_MS = 120;

const DEFAULT_TOOLTIP_SETTINGS: TooltipSettings = {
  stacking: 'single',
  openDelay: 0,
  closeDelay: 0,
};

const TooltipSettingsContext = createContext<TooltipSettings>(
  DEFAULT_TOOLTIP_SETTINGS,
);

export function TooltipProvider({
  stacking,
  openDelay,
  closeDelay,
  children,
}: Partial<TooltipSettings> & {
  readonly children: ReactNode;
}): JSX.Element {
  const parent = useContext(TooltipSettingsContext);
  const value = useMemo(
    (): TooltipSettings => ({
      stacking: stacking ?? parent.stacking,
      openDelay: openDelay ?? parent.openDelay,
      closeDelay: closeDelay ?? parent.closeDelay,
    }),
    [closeDelay, openDelay, parent, stacking],
  );
  return (
    <TooltipSettingsContext.Provider value={value}>
      {children}
    </TooltipSettingsContext.Provider>
  );
}

export function HostTooltipProvider({
  stacking,
  children,
}: {
  readonly stacking?: TooltipStacking;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <TooltipProvider stacking={stacking} {...HOST_TOOLTIP_TIMINGS}>
      {children}
    </TooltipProvider>
  );
}

interface SurfaceRect {
  readonly top: number;
  readonly centerX: number;
}

interface OpenTooltip {
  readonly close: () => void;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly surfaceRef: RefObject<HTMLElement | null>;
  leaving: boolean;
  rect: SurfaceRect | null;
}

interface TooltipWindow {
  readonly entries: Set<OpenTooltip>;
  lastClosedAt: number;
  lastRect: SurfaceRect | null;
}

const tooltipWindows = new WeakMap<Document, TooltipWindow>();

function tooltipWindow(doc: Document): TooltipWindow {
  let state = tooltipWindows.get(doc);
  if (!state) {
    state = {
      entries: new Set(),
      lastClosedAt: Number.NEGATIVE_INFINITY,
      lastRect: null,
    };
    tooltipWindows.set(doc, state);
  }
  return state;
}

function belongsWith(open: OpenTooltip, trigger: HTMLElement): boolean {
  const openTrigger = open.triggerRef.current;
  return (
    open.surfaceRef.current?.contains(trigger) === true ||
    openTrigger?.contains(trigger) === true ||
    (openTrigger !== null && trigger.contains(openTrigger))
  );
}

function measure(surface: HTMLElement): SurfaceRect {
  const rect = surface.getBoundingClientRect();
  return { top: rect.top, centerX: rect.left + rect.width / 2 };
}

export interface TooltipHandoff {
  readonly pointerOpenDelay: (requested: number) => number;
  readonly closeDelay: number;
  readonly setLeaving: (leaving: boolean) => void;
}

export function useTooltipHandoff({
  open,
  positioned,
  close,
  triggerRef,
  surfaceRef,
  slide = false,
}: {
  readonly open: boolean;
  readonly positioned: boolean;
  readonly close: () => void;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly surfaceRef: RefObject<HTMLElement | null>;
  readonly slide?: boolean;
}): TooltipHandoff {
  const settings = useContext(TooltipSettingsContext);
  const entryRef = useRef<OpenTooltip | null>(null);
  const slideFromRef = useRef<SurfaceRect | null>(null);
  const { stacking } = settings;

  useLayoutEffect((): (() => void) | undefined => {
    if (!open) return undefined;
    const trigger = triggerRef.current;
    if (!trigger) return undefined;
    const state = tooltipWindow(trigger.ownerDocument);
    let from: SurfaceRect | null = null;
    for (const other of [...state.entries]) {
      if (other.close === close || belongsWith(other, trigger)) continue;
      if (!other.leaving && stacking !== 'single') continue;
      from = other.rect ?? from;
      state.entries.delete(other);
      other.close();
    }
    if (!from && Date.now() - state.lastClosedAt < TOOLTIP_WARM_MS) {
      from = state.lastRect;
    }
    slideFromRef.current = from;
    const entry: OpenTooltip = {
      close,
      triggerRef,
      surfaceRef,
      leaving: false,
      rect: null,
    };
    state.entries.add(entry);
    entryRef.current = entry;
    return (): void => {
      if (state.entries.delete(entry) && entry.leaving) {
        state.lastClosedAt = Date.now();
        state.lastRect = entry.rect;
      }
      if (entryRef.current === entry) entryRef.current = null;
    };
  }, [stacking, open, close, triggerRef, surfaceRef]);

  useLayoutEffect((): (() => void) | undefined => {
    const surface = surfaceRef.current;
    const entry = entryRef.current;
    if (!open || !positioned || !surface || !entry) return undefined;
    const rect = measure(surface);
    entry.rect = rect;
    const resized =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((): void => {
            entry.rect = measure(surface);
          });
    resized?.observe(surface);
    const stop = (): void => resized?.disconnect();
    const from = slideFromRef.current;
    slideFromRef.current = null;
    if (!slide || !from || typeof surface.animate !== 'function') return stop;
    const view = surface.ownerDocument.defaultView;
    if (view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return stop;
    }
    const dx = from.centerX - rect.centerX;
    const dy = from.top - rect.top;
    if (dx === 0 && dy === 0) return stop;
    surface.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], {
      duration: HANDOFF_SLIDE_MS,
      easing: 'ease-out',
    });
    return stop;
  }, [open, positioned, slide, surfaceRef]);

  const pointerOpenDelay = useCallback(
    (requested: number): number => {
      const trigger = triggerRef.current;
      if (trigger) {
        const state = tooltipWindow(trigger.ownerDocument);
        const showing = [...state.entries].some(
          (other) =>
            other.leaving &&
            other.triggerRef !== triggerRef &&
            !belongsWith(other, trigger),
        );
        if (showing || Date.now() - state.lastClosedAt < TOOLTIP_WARM_MS) {
          return 0;
        }
      }
      return Math.max(requested, settings.openDelay);
    },
    [settings.openDelay, triggerRef],
  );

  const setLeaving = useCallback((leaving: boolean): void => {
    if (entryRef.current) entryRef.current.leaving = leaving;
  }, []);

  return useMemo(
    (): TooltipHandoff => ({
      pointerOpenDelay,
      closeDelay: settings.closeDelay,
      setLeaving,
    }),
    [pointerOpenDelay, setLeaving, settings.closeDelay],
  );
}
