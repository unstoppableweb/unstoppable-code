import type { BrowserWindow } from 'electron';

export interface FocusTrackedWindow {
  on(event: 'focus', listener: () => void): unknown;
  on(event: 'closed', listener: () => void): unknown;
}

export class WindowFocusRecency<TWindow extends FocusTrackedWindow> {
  private readonly focusedAt = new Map<TWindow, number>();
  private sequence = 0;

  track(window: TWindow): void {
    window.on('focus', () => {
      this.sequence += 1;
      this.focusedAt.set(window, this.sequence);
    });
    window.on('closed', () => {
      this.focusedAt.delete(window);
    });
  }

  lastFocusedAt(window: TWindow): number | undefined {
    return this.focusedAt.get(window);
  }
}

export const primaryWindowFocus = new WindowFocusRecency<BrowserWindow>();
