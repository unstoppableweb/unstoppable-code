export interface ActivationWindow {
  isDestroyed(): boolean;
}

export type AppActivationTarget<TWindow> =
  | { kind: 'focus'; window: TWindow }
  | { kind: 'recreate-main' };

export interface AppActivationWindows<TWindow> {
  mainWindow: TWindow | null;
  remoteWindows: readonly TWindow[];
  lastFocusedAt: (window: TWindow) => number | undefined;
}

function isLive<TWindow extends ActivationWindow>(
  window: TWindow | null,
): window is TWindow {
  return window !== null && !window.isDestroyed();
}

export function resolveAppActivationTarget<TWindow extends ActivationWindow>(
  windows: AppActivationWindows<TWindow>,
): AppActivationTarget<TWindow> {
  const remoteWindows = windows.remoteWindows.filter(isLive);
  const candidates = isLive(windows.mainWindow)
    ? [windows.mainWindow, ...remoteWindows]
    : remoteWindows;
  if (candidates.length === 0) return { kind: 'recreate-main' };

  let target: TWindow | null = null;
  let targetFocusedAt = 0;
  for (const window of candidates) {
    const focusedAt = windows.lastFocusedAt(window);
    if (focusedAt !== undefined && focusedAt > targetFocusedAt) {
      target = window;
      targetFocusedAt = focusedAt;
    }
  }
  if (target !== null) return { kind: 'focus', window: target };
  if (isLive(windows.mainWindow)) {
    return { kind: 'focus', window: windows.mainWindow };
  }
  return { kind: 'focus', window: candidates[candidates.length - 1] };
}

export function resolveTrayOpenTarget<TWindow extends ActivationWindow>(
  windows: AppActivationWindows<TWindow>,
): AppActivationTarget<TWindow> {
  if (isLive(windows.mainWindow)) {
    return { kind: 'focus', window: windows.mainWindow };
  }
  return resolveAppActivationTarget(windows);
}
