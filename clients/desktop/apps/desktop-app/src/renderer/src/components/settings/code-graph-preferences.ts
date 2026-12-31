import type {
  CodeGraphPreferenceMode,
  CodeGraphPreferences,
} from '@canopy/desktop-shared/types';

export const MIN_GENERATION_TIMEOUT_MINUTES = 1;
export const MAX_GENERATION_TIMEOUT_MINUTES = 1440;
export const DEFAULT_GENERATION_TIMEOUT_MINUTES = 30;

const CODE_GRAPH_PREFERENCE_MODES: readonly CodeGraphPreferenceMode[] = [
  'enabled',
  'disabled',
  'selected-workspaces',
];

export const DEFAULT_CODE_GRAPH_PREFERENCES: CodeGraphPreferences = {
  mode: 'enabled',
  selectedWorkspaceIds: [],
  generationTimeoutMinutes: DEFAULT_GENERATION_TIMEOUT_MINUTES,
};

export function isValidGenerationTimeoutMinutes(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= MIN_GENERATION_TIMEOUT_MINUTES &&
    value <= MAX_GENERATION_TIMEOUT_MINUTES
  );
}

export function normalizeCodeGraphPreferences(
  value: CodeGraphPreferences | undefined | null,
): CodeGraphPreferences {
  if (!value || typeof value !== 'object') {
    return { ...DEFAULT_CODE_GRAPH_PREFERENCES };
  }

  const mode = CODE_GRAPH_PREFERENCE_MODES.includes(value.mode)
    ? value.mode
    : DEFAULT_CODE_GRAPH_PREFERENCES.mode;

  const selectedWorkspaceIds = Array.isArray(value.selectedWorkspaceIds)
    ? value.selectedWorkspaceIds.filter(
        (id): id is string => typeof id === 'string',
      )
    : [];

  const rawTimeout = value.generationTimeoutMinutes;
  const generationTimeoutMinutes = isValidGenerationTimeoutMinutes(rawTimeout)
    ? rawTimeout
    : DEFAULT_GENERATION_TIMEOUT_MINUTES;

  return { mode, selectedWorkspaceIds, generationTimeoutMinutes };
}
