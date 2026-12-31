import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { LearnFromChatsSetting } from '@canopy/ui-app/local-memory';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { ToggleSwitch } from '@canopy/ui-shared/components';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { SettingsRow } from './SettingsLayout';

const TOGGLE_ID = 'settings-local-memory-enabled';
const TOGGLE_LABEL = 'Use local memory';

export function LocalMemoryRows(): JSX.Element {
  const [enabled, setEnabled] = useState(false);
  const [learnFromChats, setLearnFromChats] = useState(false);
  const learningAvailable = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key),
  );
  const [loaded, setLoaded] = useState(false);
  const syncedRevision = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const revision = syncedRevision.current;
    void window.api
      .loadPreferences()
      .then((preferences) => {
        if (cancelled || syncedRevision.current !== revision) return;
        setEnabled(preferences.localMemoryEnabled);
        setLearnFromChats(preferences.localMemoryLearnFromChats);
        setLoaded(true);
      })
      .catch(() => {});
    return (): void => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window.api.onPreferencesSynced !== 'function') {
      return undefined;
    }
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
