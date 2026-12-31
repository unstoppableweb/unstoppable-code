import type {
  TerminalSettings,
  TerminalPreset,
  TerminalShellProfile,
  TerminalShellProfileId,
} from '@canopy/desktop-shared/types';

let cached: TerminalShellProfile[] | null = null;
let inFlight: Promise<TerminalShellProfile[]> | null = null;
let cachedPanelPreferences: TerminalPanelPreferences | null = null;
let panelPreferencesSaveGeneration = 0;
let panelPreferencesInFlight: Promise<TerminalPanelPreferences> | null = null;

export interface TerminalPanelPreferences {
  revision: number;
  disabledTerminalShellProfileIds: TerminalShellProfileId[];
  terminalPresets: TerminalPreset[];
}

const DEFAULT_PANEL_PREFERENCES: TerminalPanelPreferences = {
  revision: 0,
  disabledTerminalShellProfileIds: [],
  terminalPresets: [],
};

function terminalPanelPreferencesFrom(
  preferences: TerminalSettings,
): TerminalPanelPreferences {
  return {
    revision: preferences.revision,
    disabledTerminalShellProfileIds: [
      ...preferences.disabledTerminalShellProfileIds,
    ],
    terminalPresets: preferences.terminalPresets.map((preset) => ({
      ...preset,
      ...(preset.icon ? { icon: { ...preset.icon } } : {}),
    })),
  };
}

export function getCachedTerminalShellProfiles():
  | TerminalShellProfile[]
  | null {
  return cached;
}

export function loadTerminalShellProfiles(): Promise<TerminalShellProfile[]> {
  if (cached !== null) return Promise.resolve(cached);
  if (inFlight !== null) return inFlight;

  const terminalApi = window.api?.terminal;
  if (!terminalApi) return Promise.resolve([]);

  inFlight = terminalApi
    .listProfiles()
    .then((profiles) => {
      cached = profiles;
      return profiles;
    })
    .catch(() => [])
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

export function prefetchTerminalShellProfiles(): void {
  void loadTerminalShellProfiles();
  void loadTerminalPanelPreferences();
}

export function getCachedTerminalPanelPreferences(): TerminalPanelPreferences | null {
  return cachedPanelPreferences;
}

export function setCachedTerminalPanelPreferences(
  preferences: TerminalSettings,
): void {
  panelPreferencesSaveGeneration += 1;
  cachedPanelPreferences = terminalPanelPreferencesFrom(preferences);
}

export function loadTerminalPanelPreferences(): Promise<TerminalPanelPreferences> {
  if (cachedPanelPreferences !== null) {
    return Promise.resolve(cachedPanelPreferences);
  }
  if (panelPreferencesInFlight !== null) return panelPreferencesInFlight;
  if (!window.api?.terminal?.getSettings) {
    return Promise.resolve(DEFAULT_PANEL_PREFERENCES);
  }

  const saveGeneration = panelPreferencesSaveGeneration;
  panelPreferencesInFlight = window.api.terminal
    .getSettings()
    .then((preferences) => {
      const next = terminalPanelPreferencesFrom(preferences);
      if (saveGeneration === panelPreferencesSaveGeneration)
        cachedPanelPreferences = next;
      return next;
    })
    .catch(() => DEFAULT_PANEL_PREFERENCES)
    .finally(() => {
      panelPreferencesInFlight = null;
    });
  return panelPreferencesInFlight;
}

export async function fetchTerminalPanelPreferences(): Promise<TerminalPanelPreferences> {
  const saveGeneration = panelPreferencesSaveGeneration;
  const preferences = await window.api.terminal.getSettings();
  const next = terminalPanelPreferencesFrom(preferences);
  if (saveGeneration === panelPreferencesSaveGeneration)
    cachedPanelPreferences = next;
  return next;
}
