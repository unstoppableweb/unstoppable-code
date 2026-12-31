import {
  hasClosestMethod,
  isShortcutEvent,
  readTargetOwnerDocument,
  type ShortcutEventLike,
} from './shortcut-target';
import {
  SURFACE_FIND_BAR_SELECTOR,
  findControllerKey,
  useSurfaceFindStore,
  type FindSurfaceMode,
} from './surface-find-store';

export interface FindTarget {
  mode: FindSurfaceMode;
  scopeKey: string;
}

export interface FindShortcutEvent extends ShortcutEventLike {
  preventDefault: () => void;
  target: EventTarget | null;
  defaultPrevented?: boolean;
}

const FIND_SURFACE_SELECTOR = '[data-find-surface], [data-browser-surface]';

function isElementLike(value: unknown): value is Element {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getAttribute' in value &&
    typeof value.getAttribute === 'function'
  );
}

function parseFindMode(value: string | null): FindSurfaceMode | null {
  switch (value) {
    case 'chat':
    case 'browser':
    case 'file':
    case 'plan':
    case 'diagram':
    case 'terminal':
      return value;
    default:
      return null;
  }
}

export function readFindSurfaceElement(element: Element): FindTarget | null {
  if (element.hasAttribute('data-browser-surface')) {
    const browserId = element.getAttribute('data-browser-id');
    return browserId ? { mode: 'browser', scopeKey: browserId } : null;
  }
  const mode = parseFindMode(element.getAttribute('data-find-surface'));
  const scopeKey = element.getAttribute('data-find-scope');
  return mode !== null && scopeKey ? { mode, scopeKey } : null;
}

function isRegistered(target: FindTarget | null): target is FindTarget {
  return (
    target !== null &&
    useSurfaceFindStore.getState().hasController(target.mode, target.scopeKey)
  );
}

export function resolveFindTarget(
  target: EventTarget | null,
  fallback: () => FindTarget | null,
): FindTarget | null {
  if (hasClosestMethod(target)) {
    if (isElementLike(target.closest(SURFACE_FIND_BAR_SELECTOR))) {
      const state = useSurfaceFindStore.getState();
      const scopeKey =
        state.mode === null ? undefined : state.activeScope[state.mode];
      if (state.open && state.mode !== null && scopeKey !== undefined) {
        return { mode: state.mode, scopeKey };
      }
    }
    const browser = target.closest('[data-browser-surface]');
    if (isElementLike(browser)) {
      return readFindSurfaceElement(browser);
    }
    const surface = target.closest('[data-find-surface]');
    if (isElementLike(surface)) {
      return readFindSurfaceElement(surface);
    }
  }
  return fallback();
}

export function resolveFallbackFindTarget(
  doc: Document,
  activeGroupId: string | null,
): FindTarget | null {
  if (activeGroupId !== null) {
    const group = doc.querySelector(
      `[data-testid="panel-group-${activeGroupId}"]`,
    );
    for (const element of Array.from(
      group?.querySelectorAll(FIND_SURFACE_SELECTOR) ?? [],
    )) {
      const candidate = readFindSurfaceElement(element);
      if (isRegistered(candidate)) return candidate;
    }
    return null;
  }
  const registered = Array.from(doc.querySelectorAll(FIND_SURFACE_SELECTOR))
    .map(readFindSurfaceElement)
    .filter(isRegistered);
  return registered.length === 1 ? registered[0] : null;
}

export function runFindShortcut(
  event: FindShortcutEvent,
  fallback: () => FindTarget | null,
): boolean {
  if (!isShortcutEvent(event, 'f')) return false;
  if (event.defaultPrevented === true) {
    return false;
  }
  const dialog = hasClosestMethod(event.target)
    ? event.target.closest('[role="dialog"], [aria-modal="true"]')
    : null;
  const target = resolveFindTarget(
    event.target,
    dialog ? (): null => null : fallback,
  );
  if (!isRegistered(target)) return false;
  if (dialog) {
    const controller =
      useSurfaceFindStore.getState().controllers[
        findControllerKey(target.mode, target.scopeKey)
      ]?.controller;
    if (
      controller?.anchor.closest('[role="dialog"], [aria-modal="true"]') !==
      dialog
    )
      return false;
  }
  event.preventDefault();
  const doc = readTargetOwnerDocument(event.target) ?? document;
  useSurfaceFindStore
    .getState()
    .openFor(target.mode, target.scopeKey, doc.activeElement);
  return true;
}
