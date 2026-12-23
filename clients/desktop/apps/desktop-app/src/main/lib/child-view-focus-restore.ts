import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { App, WebContents } from 'electron';

/** The parts of a child page's `WebContents` the restore reads and drives. */
export interface ChildViewFocusContents {
  isDestroyed(): boolean;
  isFocused(): boolean;
  focus(): void;
}

/** A native view: a `View`, or a `WebContentsView` carrying a page. */
export interface ChildViewFocusView {
  readonly children: readonly ChildViewFocusView[];
  getVisible(): boolean;
  readonly webContents?: ChildViewFocusContents;
}

/** The parts of a `BrowserWindow` the restore reads. */
export interface ChildViewFocusWindow {
  readonly contentView: ChildViewFocusView;
  isDestroyed(): boolean;
}

/**
 * Whether `contents` is the page of one of `view`'s visible descendants. The
 * window's own page is `view` itself and never matches.
 */
function isVisibleChildContents(
  view: ChildViewFocusView,
  contents: ChildViewFocusContents,
): boolean {
  for (const child of view.children) {
    if (!child.getVisible()) continue;
    if (child.webContents === contents) return true;
    if (isVisibleChildContents(child, contents)) return true;
  }
  return false;
}

/**
 * Keeps keyboard focus in a window's child page across an app switch
 * (CAN-10886).
 *
 * When a window becomes active again, Electron restores focus to the window's
 * own page. On macOS it does so even when a child `WebContentsView` held focus
 * (Electron's check for focus in another view is off there), so Cmd+Tab away
 * and back moved the caret out of the docked or floating Orchestrator page, a
 * Browser tab or an overlay layer into the main page. This hands focus back to
 * the child page that held it when the window went inactive.
 *
 * On macOS every page already reports `isFocused() === false` by the time the
 * window's `blur` arrives, so the page that held focus is tracked from the
 * pages' own `focus` events, which arrive before the window's `blur`. The
 * window's `focus` arrives after Electron's restore (and the main page's
 * `focus` event that restore causes), so this runs last. A click that
 * reactivates the window lands after this and moves focus as usual.
 */
export class ChildViewFocusKeeper {
  private lastFocused: ChildViewFocusContents | null = null;
  private readonly focusedAtBlur = new WeakMap<
    ChildViewFocusWindow,
    ChildViewFocusContents
  >();

  contentsFocused(contents: ChildViewFocusContents): void {
    this.lastFocused = contents;
  }

  windowBlurred(window: ChildViewFocusWindow): void {
    const last = this.lastFocused;
    if (
      last === null ||
      last.isDestroyed() ||
      window.isDestroyed() ||
      !isVisibleChildContents(window.contentView, last)
    ) {
      this.focusedAtBlur.delete(window);
      return;
    }
    this.focusedAtBlur.set(window, last);
  }

  windowFocused(window: ChildViewFocusWindow): void {
    const remembered = this.focusedAtBlur.get(window);
    this.focusedAtBlur.delete(window);
    if (
      remembered === undefined ||
      remembered.isDestroyed() ||
      window.isDestroyed()
    ) {
      return;
    }
    // Hidden or moved to another window since: the window's own restore
    // stands.
    if (!isVisibleChildContents(window.contentView, remembered)) return;
    if (remembered.isFocused()) return;
    remembered.focus();
  }
}

/**
 * Installs the {@link ChildViewFocusKeeper} for every page and window of
 * `app`. macOS only: elsewhere Electron leaves focus in a child view.
 */
export function installChildViewFocusRestore(app: App): void {
  if (hostOperatingSystem() !== 'darwin') return;
  const keeper = new ChildViewFocusKeeper();
  const track = (contents: WebContents): void => {
    contents.on('focus', () => {
      keeper.contentsFocused(contents);
    });
  };
  app.on('web-contents-created', (_event, contents): void => {
    track(contents);
  });
  app.on('browser-window-blur', (_event, window): void => {
    keeper.windowBlurred(window);
  });
  app.on('browser-window-focus', (_event, window): void => {
    keeper.windowFocused(window);
  });
}
