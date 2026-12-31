import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { App, WebContents } from 'electron';

export interface ChildViewFocusContents {
  isDestroyed(): boolean;
  isFocused(): boolean;
  focus(): void;
}

export interface ChildViewFocusView {
  readonly children: readonly ChildViewFocusView[];
  getVisible(): boolean;
  readonly webContents?: ChildViewFocusContents;
}

export interface ChildViewFocusWindow {
  readonly contentView: ChildViewFocusView;
  isDestroyed(): boolean;
}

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
    if (!isVisibleChildContents(window.contentView, remembered)) return;
    if (remembered.isFocused()) return;
    remembered.focus();
  }
}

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
