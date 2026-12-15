export type WindowStateTrackingEvent =
  | 'resize'
  | 'move'
  | 'maximize'
  | 'unmaximize'
  | 'enter-full-screen'
  | 'leave-full-screen';

export interface WindowStateTrackableWindow {
  on(event: WindowStateTrackingEvent, listener: () => void): unknown;
}

export interface WindowStateTrackingDeps<
  TWindow extends WindowStateTrackableWindow = WindowStateTrackableWindow,
> {
  getCurrentWindow: () => TWindow | null;
  debouncedSaveWindowState: (win: TWindow) => void;
  saveWindowState: (win: TWindow) => Promise<unknown> | void;
}

export function attachMainWindowStateTracking<
  TWindow extends WindowStateTrackableWindow,
>(win: TWindow, deps: WindowStateTrackingDeps<TWindow>): void {
  win.on('resize', () => {
    const currentWindow = deps.getCurrentWindow();
    if (currentWindow) deps.debouncedSaveWindowState(currentWindow);
  });
  win.on('move', () => {
    const currentWindow = deps.getCurrentWindow();
    if (currentWindow) deps.debouncedSaveWindowState(currentWindow);
  });
  win.on('maximize', () => {
    const currentWindow = deps.getCurrentWindow();
    if (currentWindow) void deps.saveWindowState(currentWindow);
  });
  win.on('unmaximize', () => {
    const currentWindow = deps.getCurrentWindow();
    if (currentWindow) void deps.saveWindowState(currentWindow);
  });
  win.on('enter-full-screen', () => {
    const currentWindow = deps.getCurrentWindow();
    if (currentWindow) void deps.saveWindowState(currentWindow);
  });
  win.on('leave-full-screen', () => {
    const currentWindow = deps.getCurrentWindow();
    if (currentWindow) void deps.saveWindowState(currentWindow);
  });
}
