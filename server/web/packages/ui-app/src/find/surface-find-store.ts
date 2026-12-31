'use client';

import { create } from 'zustand';
import type { FindSurfaceMode } from '@canopy/ui-shared/components/FindInSurfaceBar';

export type { FindSurfaceMode };

export const SURFACE_FIND_BAR_SELECTOR = '[data-testid="surface-find-bar"]';

export interface FindControllerState {
  currentIndex: number;
  totalCount: number;
  error: string | null;
}

export interface FindController {
  mode: FindSurfaceMode;
  scopeKey: string;
  title: string;
  anchor: HTMLElement;
  setQuery: (query: string) => void;
  next: () => void;
  previous: () => void;
  close: () => void;
  retry?: () => void;
}

interface RegisteredController {
  controller: FindController;
  order: number;
  title: string;
}

export interface FindScopeOption {
  key: string;
  title: string;
}

export const EMPTY_FIND_CONTROLLER_STATE: FindControllerState = {
  currentIndex: 0,
  totalCount: 0,
  error: null,
};

export interface SurfaceFindState {
  open: boolean;
  mode: FindSurfaceMode | null;
  query: string;
  focusNonce: number;
  activeScope: Partial<Record<FindSurfaceMode, string>>;
  rememberedQueries: Record<string, string>;
  controllers: Record<string, RegisteredController>;
  controllerStates: Record<string, FindControllerState>;
  returnFocus: HTMLElement | null;
  registerController: (controller: FindController) => void;
  unregisterController: (controller: FindController) => void;
  updateControllerState: (
    mode: FindSurfaceMode,
    scopeKey: string,
    state: FindControllerState,
  ) => void;
  setControllerTitle: (
    mode: FindSurfaceMode,
    scopeKey: string,
    title: string,
  ) => void;
  hasController: (mode: FindSurfaceMode, scopeKey: string) => boolean;
  openFor: (
    mode: FindSurfaceMode,
    scopeKey: string,
    returnFocus?: Element | null,
  ) => void;
  switchMode: (mode: FindSurfaceMode, scopeKey?: string) => void;
  setQuery: (query: string) => void;
  next: () => void;
  previous: () => void;
  close: () => void;
}

export function findControllerKey(
  mode: FindSurfaceMode,
  scopeKey: string,
): string {
  return `${mode}:${scopeKey}`;
}

export function getActiveFindController(
  state: Pick<
    SurfaceFindState,
    'open' | 'mode' | 'activeScope' | 'controllers'
  >,
): FindController | null {
  if (!state.open || state.mode === null) return null;
  const scopeKey = state.activeScope[state.mode];
  if (scopeKey === undefined) return null;
  return (
    state.controllers[findControllerKey(state.mode, scopeKey)]?.controller ??
    null
  );
}

export function getAvailableFindModes(
  controllers: Record<string, RegisteredController>,
  doc?: Document,
): FindSurfaceMode[] {
  const modes = new Set<FindSurfaceMode>();
  for (const entry of Object.values(controllers)) {
    if (isFindControllerShown(entry.controller, doc)) {
      modes.add(entry.controller.mode);
    }
  }
  return Array.from(modes);
}

export function getFindScopes(
  controllers: Record<string, RegisteredController>,
  mode: FindSurfaceMode,
  doc?: Document,
): FindScopeOption[] {
  const entries = Object.values(controllers).filter(
    (entry) =>
      entry.controller.mode === mode &&
      isFindControllerShown(entry.controller, doc),
  );
  const rects = new Map(
    entries.length > 1
      ? entries.map((entry) => [
          entry,
          entry.controller.anchor.getBoundingClientRect(),
        ])
      : [],
  );
  return entries
    .sort((a, b) => {
      const ra = rects.get(a);
      const rb = rects.get(b);
      return (ra && rb ? compareReadingOrder(ra, rb) : 0) || a.order - b.order;
    })
    .map((entry) => ({ key: entry.controller.scopeKey, title: entry.title }));
}

function compareReadingOrder(a: DOMRect, b: DOMRect): number {
  const sharedRows = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return sharedRows > 0 ? a.left - b.left : a.top - b.top;
}

function isFindControllerShown(
  controller: FindController,
  doc?: Document,
): boolean {
  return doc === undefined || controller.anchor.ownerDocument === doc;
}

export function isInsideSurfaceFindBar(element: Element | null): boolean {
  return element?.closest(SURFACE_FIND_BAR_SELECTOR) != null;
}

export function isHtmlElementInAnyRealm(
  element: Element | null | undefined,
): element is HTMLElement {
  if (!element) return false;
  const realm = element.ownerDocument.defaultView;
  return (
    element instanceof HTMLElement ||
    (realm !== null && element instanceof realm.HTMLElement)
  );
}

function newestScopeFor(
  controllers: Record<string, RegisteredController>,
  mode: FindSurfaceMode,
  doc?: Document,
): string | null {
  let newest: RegisteredController | null = null;
  for (const entry of Object.values(controllers)) {
    if (entry.controller.mode !== mode) continue;
    if (!isFindControllerShown(entry.controller, doc)) continue;
    if (newest === null || entry.order > newest.order) newest = entry;
  }
  return newest?.controller.scopeKey ?? null;
}

function sameControllerState(
  a: FindControllerState | undefined,
  b: FindControllerState,
): boolean {
  return (
    a !== undefined &&
    a.currentIndex === b.currentIndex &&
    a.totalCount === b.totalCount &&
    a.error === b.error
  );
}

let registrationOrder = 0;

export const useSurfaceFindStore = create<SurfaceFindState>()((set, get) => {
  const closeBar = (restoreFocus: boolean): void => {
    const state = get();
    if (!state.open) return;
    const active = getActiveFindController(state);
    active?.close();
    const { returnFocus } = state;
    const rememberedQueries =
      active && state.query.length > 0
        ? {
            ...state.rememberedQueries,
            [findControllerKey(active.mode, active.scopeKey)]: state.query,
          }
        : state.rememberedQueries;
    set({
      open: false,
      mode: null,
      query: '',
      returnFocus: null,
      rememberedQueries,
    });
    if (!restoreFocus) return;
    if (returnFocus?.isConnected) {
      returnFocus.focus();
    } else if (active?.anchor.isConnected) {
      active.anchor.focus();
    }
  };

  return {
    open: false,
    mode: null,
    query: '',
    focusNonce: 0,
    activeScope: {},
    rememberedQueries: {},
    controllers: {},
    controllerStates: {},
    returnFocus: null,

    registerController: (controller): void => {
      const key = findControllerKey(controller.mode, controller.scopeKey);
      const existing = get().controllers[key];
      registrationOrder += 1;
      set((state) => ({
        controllers: {
          ...state.controllers,
          [key]: {
            controller,
            order: existing?.order ?? registrationOrder,
            title: controller.title,
          },
        },
      }));
    },

    unregisterController: (controller): void => {
      const key = findControllerKey(controller.mode, controller.scopeKey);
      const state = get();
      if (state.controllers[key]?.controller !== controller) return;
      if (getActiveFindController(state) === controller) {
        closeBar(
          isInsideSurfaceFindBar(controller.anchor.ownerDocument.activeElement),
        );
      }
      set((current) => {
        const controllers = { ...current.controllers };
        delete controllers[key];
        const controllerStates = { ...current.controllerStates };
        delete controllerStates[key];
        const activeScope = { ...current.activeScope };
        if (activeScope[controller.mode] === controller.scopeKey) {
          delete activeScope[controller.mode];
        }
        return { controllers, controllerStates, activeScope };
      });
    },

    updateControllerState: (mode, scopeKey, next): void => {
      const key = findControllerKey(mode, scopeKey);
      if (sameControllerState(get().controllerStates[key], next)) return;
      set((state) => ({
        controllerStates: { ...state.controllerStates, [key]: next },
      }));
    },

    setControllerTitle: (mode, scopeKey, title): void => {
      const key = findControllerKey(mode, scopeKey);
      const entry = get().controllers[key];
      if (!entry || entry.title === title) return;
      set((state) => ({
        controllers: { ...state.controllers, [key]: { ...entry, title } },
      }));
    },

    hasController: (mode, scopeKey): boolean =>
      findControllerKey(mode, scopeKey) in get().controllers,

    openFor: (mode, scopeKey, returnFocus): void => {
      const state = get();
      const entry = state.controllers[findControllerKey(mode, scopeKey)];
      if (!entry) return;
      if (
        state.open &&
        state.mode === mode &&
        state.activeScope[mode] === scopeKey
      ) {
        set({ focusNonce: state.focusNonce + 1 });
        return;
      }
      const previous = getActiveFindController(state);
      previous?.close();
      const sameFocusBoundary =
        previous?.anchor.ownerDocument ===
          entry.controller.anchor.ownerDocument &&
        previous?.anchor.closest('[role="dialog"], [aria-modal="true"]') ===
          entry.controller.anchor.closest(
            '[role="dialog"], [aria-modal="true"]',
          );
      const nextReturnFocus =
        state.open && sameFocusBoundary
          ? state.returnFocus
          : isHtmlElementInAnyRealm(returnFocus) &&
              !isInsideSurfaceFindBar(returnFocus)
            ? returnFocus
            : null;
      const query = state.open
        ? state.query
        : (state.rememberedQueries[findControllerKey(mode, scopeKey)] ?? '');
      const rememberedQueries =
        previous && state.query.length > 0
          ? {
              ...state.rememberedQueries,
              [findControllerKey(previous.mode, previous.scopeKey)]:
                state.query,
            }
          : state.rememberedQueries;
      set({
        open: true,
        mode,
        query,
        rememberedQueries,
        activeScope: { ...state.activeScope, [mode]: scopeKey },
        focusNonce: state.focusNonce + 1,
        returnFocus: nextReturnFocus,
      });
      entry.controller.setQuery(query);
    },

    switchMode: (mode, chosen): void => {
      const state = get();
      const doc = getActiveFindController(state)?.anchor.ownerDocument;
      const chosenEntry =
        chosen === undefined
          ? undefined
          : state.controllers[findControllerKey(mode, chosen)];
      if (
        chosen !== undefined &&
        chosenEntry !== undefined &&
        isFindControllerShown(chosenEntry.controller, doc)
      ) {
        state.openFor(mode, chosen);
        return;
      }
      const remembered = state.activeScope[mode];
      const rememberedEntry =
        remembered === undefined
          ? undefined
          : state.controllers[findControllerKey(mode, remembered)];
      const scopeKey =
        remembered !== undefined &&
        rememberedEntry !== undefined &&
        isFindControllerShown(rememberedEntry.controller, doc)
          ? remembered
          : newestScopeFor(state.controllers, mode, doc);
      if (scopeKey === null) return;
      state.openFor(mode, scopeKey);
    },

    setQuery: (query): void => {
      set({ query });
      getActiveFindController(get())?.setQuery(query);
    },

    next: (): void => {
      const state = get();
      if (state.query.length === 0) return;
      getActiveFindController(state)?.next();
    },

    previous: (): void => {
      const state = get();
      if (state.query.length === 0) return;
      getActiveFindController(state)?.previous();
    },

    close: (): void => closeBar(true),
  };
});
