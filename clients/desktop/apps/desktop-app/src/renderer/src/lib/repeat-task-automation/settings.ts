import type { PreferencesLoadResult } from '@canopy/desktop-shared/types';
import { normalizeSuggestionsState } from '@canopy/protocol/suggestions';
import { clearRepeatTaskHistory, type RepeatTaskStorage } from './history';
import { useRepeatTaskOfferStore } from './offerStore';

export function readRepeatTaskSuggestionsEnabled(
  preferences: Partial<
    Pick<
      PreferencesLoadResult,
      'suggestions' | 'repeatTaskAutomationSuggestionsEnabled'
    >
  > &
    Pick<PreferencesLoadResult, '__error'>,
): boolean | null {
  if (preferences.__error !== undefined) return null;
  const suggestions = normalizeSuggestionsState(
    preferences.suggestions,
    preferences.repeatTaskAutomationSuggestionsEnabled,
  );
  return (
    suggestions.enabled &&
    suggestions.dismissed['repeat-task-automation'] === undefined
  );
}

export async function loadRepeatTaskSuggestionsEnabled(): Promise<
  boolean | null
> {
  try {
    const api = typeof window === 'undefined' ? undefined : window.api;
    if (!api || typeof api.loadPreferences !== 'function') return null;
    return readRepeatTaskSuggestionsEnabled(await api.loadPreferences());
  } catch {
    return null;
  }
}

let stopCount = 0;

export function repeatTaskSuggestionsStopCount(): number {
  return stopCount;
}

export function stopRepeatTaskSuggestions(storage?: RepeatTaskStorage): void {
  stopCount += 1;
  useRepeatTaskOfferStore.setState({ offer: null });
  clearRepeatTaskHistory(storage);
}
