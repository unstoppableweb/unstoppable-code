import { useEffect } from 'react';
import { useSuggestionsStore } from '@canopy/app-state';
import {
  parseSuggestionsState,
  type SuggestionId,
  type SuggestionsState,
} from '@canopy/protocol/suggestions';
import { setOsNotificationOfferSuggestionsGate } from '@/lib/osNotificationOffer';
import { stopRepeatTaskSuggestions } from '@/lib/repeat-task-automation/settings';

function categoryGate(
  committed: SuggestionsState | null,
  id: SuggestionId,
): boolean | null {
  if (committed === null) return null;
  return committed.enabled && committed.dismissed[id] === undefined;
}

export function SuggestionsPreferencesBridge(): null {
  const sync = useSuggestionsStore((state) => state.sync);
  const committed = useSuggestionsStore((state) => state.committed);
  useEffect(
    () =>
      window.api.onPreferencesSynced((preferences) => {
        const state = parseSuggestionsState(preferences.suggestions);
        if (state !== null) sync(state);
      }),
    [sync],
  );
  const osGate = categoryGate(committed, 'os-notification-offer');
  const repeatGate = categoryGate(committed, 'repeat-task-automation');
  useEffect(() => {
    setOsNotificationOfferSuggestionsGate(osGate);
  }, [osGate]);
  useEffect(() => {
    if (repeatGate === false) stopRepeatTaskSuggestions();
  }, [repeatGate]);
  return null;
}
