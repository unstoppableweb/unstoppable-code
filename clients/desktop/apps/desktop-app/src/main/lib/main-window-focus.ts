import { app, BaseWindow, BrowserWindow } from 'electron';
import { shouldShowUiAutomationWindow } from './ui-automation-window';

let resolveMainWindow: () => BrowserWindow | null = () => null;

export function setMainWindowResolver(
  resolve: () => BrowserWindow | null,
): void {
  resolveMainWindow = resolve;
}

/** The main window, for host effects that report progress to it. */
export function getMainWindow(): BrowserWindow | null {
  return resolveMainWindow();
}

export interface FocusMainWindowOptions {
  /**
   * Actively pull the window in front of the app the user is currently looking
   * at. Only set this when the user just performed an action in another app
   * that is expected to hand control back to the desktop app (finishing an
   * OAuth sign-in in the browser, for example).
   *
   * Defaults to `false`, which restores/shows the window and requests focus
   * without fighting the foreground app.
   *
   * Every caller of this helper is a user action (deep link, notification or
   * campaign click, artifact card click, focus shortcut, OAuth return), so it
   * may `show()` a hidden window. Agent- and automation-driven raises must not
   * use it while the app is in the background: on macOS `show()` is
   * `activateIgnoringOtherApps:YES`, which yanks the whole app in front of
   * whatever the user is working in (CAN-1993). See {@link isAppFrontmost}.
   *
   * Raising is best-effort and platform-dependent. On macOS this calls
   * `app.focus({ steal: true })`, which is reliable.
   *
   * On Windows the OS foreground lock means a background process usually
   * cannot raise a window directly, so this pins the window on top, raises it,
   * focuses it, and un-pins. The un-pin is deliberately last: releasing it
   * before the focus lands frequently loses the raise. Even so, when the
   * foreground lock applies the taskbar button may simply flash instead — this
   * path has not been verified on real Windows hardware.
   *
   * On Linux the behavior is left to the window manager.
   */
  steal?: boolean;
  /**
   * Order the window above its siblings after focusing it. This is a plain
   * z-order nudge, not a foreground steal, and is safe on every platform.
   */
  moveTop?: boolean;
  /**
   * Whether this raise is the person asking for the app from outside it,
   * which lets follow-up raises through for a few seconds
   * ({@link noteUserActivation}). Defaults to `true`; a request that comes
   * from inside the app (a renderer) passes `false`.
   */
  countsAsUserActivation?: boolean;
}

/**
 * Focus an explicitly supplied window. Callers that want the app's main window
 * should use {@link focusMainWindow} instead, which resolves it for them.
 */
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
    // Pin -> raise -> focus -> un-pin. Never leave the window pinned if it
    // was not already, and never un-pin one the user pinned themselves.
    //
    // The un-pin is in `finally` because callers treat focusing as
    // best-effort and swallow throws: without it, a throwing `moveTop()` or
    // `focus()` would leave the app pinned above every other application with
    // nothing to put it back.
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

/**
 * Whether one of this app's windows currently holds OS keyboard focus, i.e.
 * the user is looking at this app rather than another application. Agent- and
 * automation-driven window raises must check this before calling `show()`,
 * `focus()`, or `moveTop()` so background work never steals the foreground.
 */
export function isAppFrontmost(): boolean {
  // Only the app's own BrowserWindows: a focused in-app browser popup (a
  // sign-in) does not let another request take focus from it.
  return BrowserWindow.getFocusedWindow() !== null;
}

/** How long after a person's own raise a follow-up request may still raise. */
const USER_ACTIVATION_GRACE_MS = 3000;
let lastUserActivationAt = Number.NEGATIVE_INFINITY;

/**
 * Records that the person just asked for the app from outside it (a
 * notification click, the focus shortcut, a deep link). OS activation is
 * asynchronous, so the request that follows can arrive before a window holds
 * focus; {@link mayTakeForeground} lets it through.
 */
export function noteUserActivation(): void {
  lastUserActivationAt = Date.now();
}

/**
 * Whether the person asked for the app from outside it a moment ago
 * ({@link noteUserActivation}).
 */
export function hasRecentUserActivation(): boolean {
  return Date.now() - lastUserActivationAt < USER_ACTIVATION_GRACE_MS;
}

/**
 * Whether a window may come in front of other applications now: the person
 * is already in this app, or just asked for it. A request from the renderer
 * while neither holds cannot come from their own input, whatever it says, so
 * it must show without activating.
 */
export function mayTakeForeground(): boolean {
  return isAppFrontmost() || hasRecentUserActivation();
}

/**
 * Window presentations waiting for the person to come back to this app. Each
 * window keeps every waiting request's check (null: no condition): it shows
 * when any of them still wants it, so a request that expired (its session
 * ended, a newer open replaced it) never hides one that did not, such as the
 * first show of a window the person opened here.
 */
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

/**
 * Shows every presentation waiting for the person, once they are back in this
 * app. A focus event can arrive after they already left again; the entries
 * then keep waiting for the next one. Popup windows that are not
 * BrowserWindows call this from their own `focus` event.
 */
export function runDeferredPresentations(): void {
  // Any of the app's windows, popups included, means the person is back;
  // what waited shows there without taking their focus.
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
      // A minimized window keeps waiting, with the requests still wanted.
      if (!showWithoutFocus(window)) deferredPresentations.set(window, wanted);
    } catch {
      // Best-effort, like every other raise: one failure must not drop the rest.
    }
  }
}

/**
 * Shows `window` without focusing it: orders it on screen, above the app's
 * other windows. A minimized window is left minimized, and false says the
 * request must keep waiting. Only call it while
 * {@link mayTakeForeground} holds: on macOS `showInactive()`
 * (`orderFrontRegardless`) puts the window in front of whatever app the
 * person is using, even though it takes no keyboard focus (CAN-1993).
 */
function showWithoutFocus(window: BaseWindow): boolean {
  if (window.isDestroyed()) return true;
  // A minimized window stays where the person put it: restoring it can
  // activate it (Windows) and take focus from the window they came back to.
  // The request keeps waiting for a later return with it on screen.
  if (window.isMinimized()) return false;
  if (!window.isVisible()) window.showInactive();
  // Already on screen but possibly behind another of this app's windows (a
  // paired computer's window holding a picker): bring it up, still unfocused.
  else window.moveTop();
  return true;
}

/**
 * Presents `window` now when it may come in front of other applications;
 * otherwise waits until the person returns to this app on their own, then
 * shows it there without taking focus from the window they came back to.
 *
 * A background request (an agent, an automation, a page) never orders a
 * window on screen while the person is in another app. Restoring or showing
 * one there, even inactive, covers what they are working in.
 */
export function presentWhenForegroundAllowed(
  window: BaseWindow,
  present: () => void,
  options: {
    /** Checked when the person returns: false drops the presentation. */
    stillWanted?: () => boolean;
  } = {},
): 'presented' | 'waiting' | 'dropped' {
  // A request a newer one replaced never shows.
  if (window.isDestroyed() || options.stillWanted?.() === false) {
    return 'dropped';
  }
  if (mayTakeForeground()) {
    deferredPresentations.delete(window);
    present();
    return 'presented';
  }
  // One of the app's popups (a sign-in) has focus: the person is here, so
  // the window shows now, without taking the popup's focus. A minimized one
  // waits like any other.
  if (BaseWindow.getFocusedWindow() !== null && showWithoutFocus(window)) {
    deferredPresentations.delete(window);
    return 'presented';
  }
  // Expired checks leave as new ones arrive, and a check already waiting
  // (one unconditional entry, a session's shared check) is not added twice,
  // so the list stays short.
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

/**
 * Whether a presentation for `window` is still waiting for the person and
 * still wanted when they return.
 */
export function hasDeferredPresentation(window: BaseWindow): boolean {
  return stillWantedChecks(window).length > 0;
}

/** Drops a presentation still waiting for the person (the window was closed). */
export function cancelDeferredPresentation(window: BaseWindow): void {
  deferredPresentations.delete(window);
}

/**
 * The same as {@link presentWhenForegroundAllowed} with the usual foreground
 * presentation: restore, show and, unless `focus` is false, focus.
 */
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
