import { useSidebarStore } from '../stores/sidebarStore';

export const SIDEBAR_PREVIEW_OPEN_DELAY_MS = 0;
export const SIDEBAR_PREVIEW_CLOSE_DELAY_MS = 0;
export const SIDEBAR_PREVIEW_UNKNOWN_LEAVE_RECHECK_MS = 120;
export const SIDEBAR_EDGE_TRIGGER_PX = 4;

let openTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let suppressFocusOpen = false;
let closeDeferredByMenu = false;
let menuFlagObserver: MutationObserver | null = null;

function clearOpenTimer(): void {
  if (openTimer !== null) {
    clearTimeout(openTimer);
    openTimer = null;
  }
}

function clearCloseTimer(): void {
  if (closeTimer !== null) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
}

export function requestSidebarPreviewOpen(options?: {
  immediate?: boolean;
}): void {
  cancelSidebarPreviewClose();
  const store = useSidebarStore.getState();
  if (!store.hidden || store.previewing) return;
  if (scrimPresent()) return;
  if (options?.immediate) {
    clearOpenTimer();
    startScrimWatch();
    useSidebarStore.getState().setPreviewing(true);
    return;
  }
  if (openTimer !== null) return;
  openTimer = setTimeout(() => {
    openTimer = null;
    if (scrimPresent()) return;
    startScrimWatch();
    useSidebarStore.getState().setPreviewing(true);
  }, SIDEBAR_PREVIEW_OPEN_DELAY_MS);
}

function sidebarMenuOpen(): boolean {
  if (typeof document === 'undefined') return false;
  return document.body?.hasAttribute('data-sidebar-menu-open') ?? false;
}

function ensureMenuFlagObserver(): void {
  if (
    menuFlagObserver !== null ||
    typeof MutationObserver === 'undefined' ||
    typeof document === 'undefined' ||
    document.body === null
  ) {
    return;
  }
  menuFlagObserver = new MutationObserver(() => {
    if (sidebarMenuOpen() || !closeDeferredByMenu) return;
    closeDeferredByMenu = false;
    requestSidebarPreviewClose();
  });
  menuFlagObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-sidebar-menu-open'],
  });
}

function pointerStillInsidePreview(): boolean {
  if (typeof document === 'undefined') return false;
  return (
    document.querySelector('[data-testid="app-sidebar"]:hover') !== null ||
    document.querySelector('[data-testid="app-titlebar-corner"]:hover') !== null
  );
}

const PREVIEW_SURFACE_SELECTORS: readonly string[] = [
  '[data-testid="sidebar-panel"]',
  '[data-testid="app-titlebar-corner"]',
];

const TITLEBAR_CORNER_SELECTORS: readonly string[] = [
  '[data-testid="app-titlebar-corner"]',
];

function pointInsidePreview(x: number, y: number): boolean {
  return pointInsideAny(x, y, PREVIEW_SURFACE_SELECTORS);
}

function pointInsideAny(
  x: number,
  y: number,
  selectors: readonly string[],
): boolean {
  if (typeof document === 'undefined') return false;
  return selectors
    .map((selector) => document.querySelector(selector))
    .some((element) => {
      if (element === null) return false;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      return (
        x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
      );
    });
}

export function requestSidebarPreviewOpenFromFocus(): void {
  if (suppressFocusOpen) return;
  requestSidebarPreviewOpen({ immediate: true });
}

export function requestSidebarPreviewClose(options?: {
  immediate?: boolean;
  unknownDestination?: boolean;
  pointer?: { x: number; y: number };
}): void {
  clearOpenTimer();
  if (options?.immediate) {
    clearCloseTimer();
    closeDeferredByMenu = false;
    useSidebarStore.getState().setPreviewing(false);
    return;
  }
  if (!useSidebarStore.getState().previewing) return;
  if (
    options?.pointer !== undefined &&
    pointInsidePreview(options.pointer.x, options.pointer.y)
  ) {
    return;
  }
  if (options?.unknownDestination) {
    clearCloseTimer();
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (pointerStillInsidePreview()) return;
      if (sidebarMenuOpen()) {
        closeDeferredByMenu = true;
        ensureMenuFlagObserver();
        return;
      }
      useSidebarStore.getState().setPreviewing(false);
    }, SIDEBAR_PREVIEW_UNKNOWN_LEAVE_RECHECK_MS);
    return;
  }
  if (sidebarMenuOpen()) {
    clearCloseTimer();
    closeDeferredByMenu = true;
    ensureMenuFlagObserver();
    return;
  }
  if (closeTimer !== null) return;
  closeTimer = setTimeout(() => {
    closeTimer = null;
    useSidebarStore.getState().setPreviewing(false);
  }, SIDEBAR_PREVIEW_CLOSE_DELAY_MS);
}

let scrimObserver: MutationObserver | null = null;

function scrimPresent(): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(document.querySelectorAll('.bg-overlay-scrim')).some(
    (node) => node.getClientRects().length > 0,
  );
}

function startScrimWatch(): void {
  if (
    scrimObserver !== null ||
    typeof MutationObserver === 'undefined' ||
    typeof document === 'undefined' ||
    document.body === null
  ) {
    return;
  }
  scrimObserver = new MutationObserver(() => {
    const store = useSidebarStore.getState();
    if (!store.previewing && !store.previewPresented) return;
    if (!scrimPresent()) return;
    requestSidebarPreviewClose({ immediate: true });
    store.setPreviewSlidIn(false);
    store.setPreviewPresented(false);
  });
  scrimObserver.observe(document.body, { childList: true, subtree: true });
}

export function cancelSidebarPreviewClose(): void {
  clearCloseTimer();
  closeDeferredByMenu = false;
}

export function closeSidebarPreviewAndRefocusToggle(): void {
  requestSidebarPreviewClose({ immediate: true });
  const toggle = document.querySelector('[data-testid="sidebar-toggle"]');
  if (toggle instanceof HTMLElement) {
    suppressFocusOpen = true;
    try {
      toggle.focus();
    } finally {
      suppressFocusOpen = false;
    }
  }
}

export function handleSidebarEdgePointerMove(point: {
  x: number;
  y: number;
}): void {
  const store = useSidebarStore.getState();
  if (!store.hidden) return;
  if (point.x <= SIDEBAR_EDGE_TRIGGER_PX) {
    if (pointInsideAny(point.x, point.y, TITLEBAR_CORNER_SELECTORS)) return;
    requestSidebarPreviewOpen({ immediate: true });
    return;
  }
  if (!store.previewing) return;
  if (pointInsidePreview(point.x, point.y)) return;
  closeFromEdgeWatch();
}

function keyboardFocusInsidePreview(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (active === null) return false;
  if (
    active.closest(
      '[data-testid="app-sidebar"], [data-testid="app-titlebar-corner"]',
    ) === null
  ) {
    return false;
  }
  return active.matches(':focus-visible');
}

function closeFromEdgeWatch(options?: { unknownDestination?: boolean }): void {
  if (sidebarMenuOpen()) return;
  if (keyboardFocusInsidePreview()) return;
  requestSidebarPreviewClose(options);
}

export function startSidebarEdgeHoverWatch(): () => void {
  if (typeof window === 'undefined') return (): void => {};
  const onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    handleSidebarEdgePointerMove({ x: event.clientX, y: event.clientY });
  };
  const onPointerOut = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (event.relatedTarget !== null) return;
    if (!useSidebarStore.getState().previewing) return;
    closeFromEdgeWatch({ unknownDestination: true });
  };
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerout', onPointerOut, { passive: true });
  return (): void => {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerout', onPointerOut);
  };
}
