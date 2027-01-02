import { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type PreferencesData,
  type PreferencesSaveResult,
} from '@canopy/desktop-shared/types';
import { sendToWindow } from './window-send';

export function broadcastPreferencesSynced(
  preferences: PreferencesData | PreferencesSaveResult,
  projectForRuntime?: (preferences: PreferencesData) => PreferencesData,
): void {
  const normalized = projectForRuntime
    ? projectForRuntime(preferences)
    : preferences;
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, IPC_CHANNELS.preferencesSynced, normalized);
  }
}

export function broadcastPreferencesChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, IPC_CHANNELS.preferencesChanged);
  }
}
