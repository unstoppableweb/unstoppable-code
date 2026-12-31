import type {
  PreferencesData,
  WindowBounds,
} from '@canopy/desktop-shared/types';

export interface WindowStateSnapshotWindow {
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getNormalBounds(): WindowBounds;
}

export type PersistedMainWindowState = Pick<
  PreferencesData,
  'windowBounds' | 'windowMaximized' | 'windowFullScreen'
>;

export type WindowStateWriter = (
  state: PersistedMainWindowState,
) => Promise<unknown>;

export function captureMainWindowState(
  win: WindowStateSnapshotWindow,
): PersistedMainWindowState {
  const isMaximized = win.isMaximized();
  const isFullScreen = win.isFullScreen();
  const normalBounds = win.getNormalBounds();
  const bounds: WindowBounds = {
    x: normalBounds.x,
    y: normalBounds.y,
    width: normalBounds.width,
    height: normalBounds.height,
  };

  return {
    windowBounds: bounds,
    windowMaximized: isMaximized,
    windowFullScreen: isFullScreen,
  };
}

export async function writeWindowStateToPreferences(
  state: PersistedMainWindowState,
  writePreferences: WindowStateWriter,
): Promise<void> {
  try {
    await writePreferences(state);
  } catch {
    // Window state is opportunistic; a later preference save can recreate it.
  }
}

export function saveWindowStateWithWriter(
  win: WindowStateSnapshotWindow,
  writePreferences: WindowStateWriter,
): Promise<void> {
  return writeWindowStateToPreferences(
    captureMainWindowState(win),
    writePreferences,
  );
}
