import { singleFlight } from '../lib/single-flight';

export interface RecreatableWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  once(event: 'ready-to-show', listener: () => void): unknown;
}

export interface MainWindowRecreationDeps<TPreferences> {
  getMainWindow: () => RecreatableWindow | null;
  readPreferences: () => Promise<TPreferences>;
  createWindow: (preferences: TPreferences) => void;
  focusMainWindow: () => void;
  shouldHandleTrigger: () => boolean;
  onRecreationFailure: (error: unknown) => void;
}

export interface MainWindowRecreation {
  ensureMainWindow: () => Promise<void>;
  showMainWindow: (focus: () => void) => void;
  handleFocusShortcutTrigger: () => void;
}

export function createMainWindowRecreation<TPreferences>(
  deps: MainWindowRecreationDeps<TPreferences>,
): MainWindowRecreation {
  const liveWindow = (): RecreatableWindow | null => {
    const win = deps.getMainWindow();
    return win !== null && !win.isDestroyed() ? win : null;
  };

  const ensureMainWindow = singleFlight(async (): Promise<void> => {
    const preferences = await deps.readPreferences();
    if (liveWindow() !== null) return;
    deps.createWindow(preferences);
  });

  const showMainWindow = (focus: () => void): void => {
    if (liveWindow() !== null) {
      focus();
      return;
    }
    ensureMainWindow()
      .then(() => {
        const win = liveWindow();
        if (win === null) return;
        if (win.isVisible()) {
          focus();
          return;
        }
        win.once('ready-to-show', focus);
      })
      .catch(deps.onRecreationFailure);
  };

  const handleFocusShortcutTrigger = (): void => {
    if (!deps.shouldHandleTrigger()) return;
    showMainWindow(deps.focusMainWindow);
  };

  return { ensureMainWindow, showMainWindow, handleFocusShortcutTrigger };
}
