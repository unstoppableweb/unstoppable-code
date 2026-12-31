import type {
  PreferencesData,
  WindowBounds,
} from '@canopy/desktop-shared/types';

export type PersistedAppAdvisorWindowBounds =
  PreferencesData['appAdvisorDialogBounds'];

export interface AppAdvisorWindowStateWindow {
  getNormalBounds(): WindowBounds;
}

export type AppAdvisorWindowStateWriter = (
  state: Pick<PreferencesData, 'appAdvisorDialogBounds'>,
) => Promise<unknown>;

export function captureAppAdvisorWindowBounds(
  win: AppAdvisorWindowStateWindow,
): WindowBounds {
  const normalBounds = win.getNormalBounds();
  return {
    x: normalBounds.x,
    y: normalBounds.y,
    width: normalBounds.width,
    height: normalBounds.height,
  };
}

export async function writeAppAdvisorWindowStateToPreferences(
  bounds: PersistedAppAdvisorWindowBounds,
  writePreferences: AppAdvisorWindowStateWriter,
): Promise<void> {
  try {
    await writePreferences({ appAdvisorDialogBounds: bounds });
  } catch {
    // Window state is opportunistic; a later preference save can recreate it.
  }
}

export function saveAppAdvisorWindowStateWithWriter(
  win: AppAdvisorWindowStateWindow,
  writePreferences: AppAdvisorWindowStateWriter,
): Promise<void> {
  return writeAppAdvisorWindowStateToPreferences(
    captureAppAdvisorWindowBounds(win),
    writePreferences,
  );
}
