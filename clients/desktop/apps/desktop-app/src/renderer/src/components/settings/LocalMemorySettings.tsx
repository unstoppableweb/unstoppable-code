import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { LearnFromChatsSetting } from '@canopy/ui-app/local-memory';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { ToggleSwitch } from '@canopy/ui-shared/components';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { SettingsRow } from './SettingsLayout';

const TOGGLE_ID = 'settings-local-memory-enabled';
const TOGGLE_LABEL = 'Use local memory';

/**
 * Personalization › Memory's first rows: the local memory switch, then
 * "Learn from chats" as a row of its own while local memory is on (behind
 * its flag). The memory model is on Models; the memory folder is with the
 * memories ("Your memories").
 */
export function LocalMemoryRows(): JSX.Element {
  // Keep the toggle off until preferences load so the control never flashes
  // an assumed enabled state before the persisted opt-out is known.
  const [enabled, setEnabled] = useState(false);
  const [learnFromChats, setLearnFromChats] = useState(false);
  const learningAvailable = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key),
  );
  const [loaded, setLoaded] = useState(false);
  // Counts the preferences-synced broadcasts that delivered a value, so a
  // load that resolves after one cannot overwrite the newer synced state.
  const syncedRevision = useRef(0);

  useEffect(() => {
    let cancelled = false;
    // Each load, the one made when the page is shown again included, yields
    // only to a broadcast that arrived after it started.
    const revision = syncedRevision.current;
    void window.api
      .loadPreferences()
      .then((preferences) => {
        if (cancelled || syncedRevision.current !== revision) return;
        setEnabled(preferences.localMemoryEnabled);
        setLearnFromChats(preferences.localMemoryLearnFromChats);
        setLoaded(true);
      })
      .catch(() => {
        // Keep the conservative off-until-loaded state on load failure.
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window.api.onPreferencesSynced !== 'function') {
      return undefined;
    }
    // Keep the toggle current when the preference is persisted outside this
    // component (e.g. the App Advisor `settings.set_local_memory_enabled`
    // action); the main process broadcasts every normal preferences save.
    return window.api.onPreferencesSynced((preferences) => {
      syncedRevision.current += 1;
      setEnabled(preferences.localMemoryEnabled);
      setLearnFromChats(preferences.localMemoryLearnFromChats);
      setLoaded(true);
    });
  }, []);

  useCurrentUiStateReporter('settings.localMemory', {
    loaded,
    enabled,
    learnFromChats,
    learningAvailable,
  });

  const handleEnabledChange = useCallback((nextEnabled: boolean): void => {
    setEnabled(nextEnabled);
    void window.api.savePreferences({
      localMemoryEnabled: nextEnabled,
      localMemoryEnabledSetByUser: true,
    });
  }, []);

  return (
    <>
      <SettingsRow
        label={TOGGLE_LABEL}
        htmlFor={TOGGLE_ID}
        description="Save knowledge on this device and reuse it across your chats."
        dataTestId="settings-agents-memory-local"
        control={
          <ToggleSwitch
            id={TOGGLE_ID}
            checked={enabled}
            label={TOGGLE_LABEL}
            onChange={handleEnabledChange}
            dataTestId="local-memory-enabled-toggle"
          />
        }
      />
      {learningAvailable && loaded && enabled && (
        <LearnFromChatsSetting
          enabled={learnFromChats}
          save={async (next) => {
            const revision = syncedRevision.current;
            await window.api.savePreferences({
              localMemoryLearnFromChats: next,
            });
            if (syncedRevision.current === revision) setLearnFromChats(next);
          }}
        />
      )}
    </>
  );
}
