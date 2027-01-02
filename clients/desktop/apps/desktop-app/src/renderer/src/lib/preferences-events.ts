import type {
  PreferencesData,
  PreferencesSaveResult,
} from '@canopy/desktop-shared/types';

export const CANOPY_PREFERENCES_UPDATED_EVENT = 'canopy:preferences-updated';

function isPreferencesData(value: unknown): value is PreferencesData {
  return (
    typeof value === 'object' &&
    value !== null &&
    'showDiagnosticsPill' in value &&
    typeof value.showDiagnosticsPill === 'boolean'
  );
}

export function emitPreferencesUpdated(
  preferences: PreferencesData | PreferencesSaveResult,
): void {
  if (typeof window === 'undefined') return;
  if (
    '__preferencesUnconfirmed' in preferences &&
    preferences.__preferencesUnconfirmed === true
  )
    return;
  window.dispatchEvent(
    new CustomEvent<PreferencesData>(CANOPY_PREFERENCES_UPDATED_EVENT, {
      detail: preferences,
    }),
  );
}

export function subscribePreferencesUpdated(
  listener: (preferences: PreferencesData) => void,
): () => void {
  if (typeof window === 'undefined') {
    return (): void => {};
  }
  const handler = (event: Event): void => {
    if (!(event instanceof CustomEvent)) {
      return;
    }
    if (isPreferencesData(event.detail)) {
      listener(event.detail);
    }
  };
  window.addEventListener(CANOPY_PREFERENCES_UPDATED_EVENT, handler);
  return (): void => {
    window.removeEventListener(CANOPY_PREFERENCES_UPDATED_EVENT, handler);
  };
}
