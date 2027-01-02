import { app, BaseWindow, BrowserWindow } from 'electron';
import { shouldShowUiAutomationWindow } from './ui-automation-window';

let resolveMainWindow: () => BrowserWindow | null = () => null;

export function setMainWindowResolver(
  resolve: () => BrowserWindow | null,
): void {
  resolveMainWindow = resolve;
}

export function getMainWindow(): BrowserWindow | null {
  return resolveMainWindow();
}

export interface FocusMainWindowOptions {
  steal?: boolean;
  moveTop?: boolean;
  countsAsUserActivation?: boolean;
}

export function focusWindow(
  window: BrowserWindow | null,
  options?: FocusMainWindowOptions,
): void {
  if (!window || window.isDestroyed()) return;
  if (!shouldShowUiAutomationWindow()) return;
  if (options?.countsAsUserActivation !== false) noteUserActivation();

  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();

  if (options?.steal && process.platform === 'win32') {
    const alreadyPinned = window.isAlwaysOnTop();
    if (!alreadyPinned) window.setAlwaysOnTop(true);
    try {
      window.moveTop?.();
      window.focus();
    } finally {
      if (!alreadyPinned) window.setAlwaysOnTop(false);
    }
    return;
  }

  if (options?.steal && process.platform === 'darwin') {
    app.focus({ steal: true });
  }

  window.focus();
  if (options?.moveTop) window.moveTop?.();
}

export function focusMainWindow(options?: FocusMainWindowOptions): void {
  focusWindow(resolveMainWindow(), options);
}

export function isAppFrontmost(): boolean {
  return BrowserWindow.getFocusedWindow() !== null;
}

const USER_ACTIVATION_GRACE_MS = 3000;
let lastUserActivationAt = Number.NEGATIVE_INFINITY;

export function noteUserActivation(): void {
  lastUserActivationAt = Date.now();
}

export function hasRecentUserActivation(): boolean {
  return Date.now() - lastUserActivationAt < USER_ACTIVATION_GRACE_MS;
}

export function mayTakeForeground(): boolean {
  return isAppFrontmost() || hasRecentUserActivation();
}

const deferredPresentations = new Map<
  BaseWindow,
  Array<(() => boolean) | null>
>();

function stillWantedChecks(window: BaseWindow): Array<(() => boolean) | null> {
  return (deferredPresentations.get(window) ?? []).filter(
    (check) => check === null || check(),
  );
}
let returnListenerInstalled = false;

export function runDeferredPresentations(): void {
  if (
    deferredPresentations.size === 0 ||
    BaseWindow.getFocusedWindow() === null
  ) {
    return;
  }
  const windows = Array.from(deferredPresentations.keys());
  for (const window of windows) {
    const wanted = stillWantedChecks(window);
    deferredPresentations.delete(window);
    if (wanted.length === 0) continue;
    try {
      if (!showWithoutFocus(window)) deferredPresentations.set(window, wanted);
    } catch {}
  }
}

function showWithoutFocus(window: BaseWindow): boolean {
  if (window.isDestroyed()) return true;
  if (window.isMinimized()) return false;
  if (!window.isVisible()) window.showInactive();
  else window.moveTop();
  return true;
}

export function presentWhenForegroundAllowed(
  window: BaseWindow,
  present: () => void,
  options: {
    stillWanted?: () => boolean;
  } = {},
): 'presented' | 'waiting' | 'dropped' {
  if (window.isDestroyed() || options.stillWanted?.() === false) {
    return 'dropped';
  }
  if (mayTakeForeground()) {
    deferredPresentations.delete(window);
    present();
    return 'presented';
  }
  if (BaseWindow.getFocusedWindow() !== null && showWithoutFocus(window)) {
    deferredPresentations.delete(window);
    return 'presented';
  }
  const checks = stillWantedChecks(window);
  const check = options.stillWanted ?? null;
  if (!checks.includes(check)) checks.push(check);
  deferredPresentations.set(window, checks);
  if (!returnListenerInstalled) {
    returnListenerInstalled = true;
    app.on('browser-window-focus', runDeferredPresentations);
  }
  return 'waiting';
}

export function hasDeferredPresentation(window: BaseWindow): boolean {
  return stillWantedChecks(window).length > 0;
}

export function cancelDeferredPresentation(window: BaseWindow): void {
  deferredPresentations.delete(window);
}

export function presentMainWindowForAgent(): void {
  const window = resolveMainWindow();
  if (!window) return;
  presentWhenForegroundAllowed(window, (): void => {
    focusWindow(window, { countsAsUserActivation: false });
  });
}

export function revealWindow(
  window: BaseWindow,
  options: { focus?: boolean; stillWanted?: () => boolean } = {},
): void {
  presentWhenForegroundAllowed(
    window,
    (): void => {
      if (window.isMinimized()) window.restore();
      if (options.focus === false) {
        if (!window.isVisible()) window.showInactive();
        return;
      }
      window.show();
      window.focus();
    },
    { stillWanted: options.stillWanted },
  );
}
