import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  ErrorBanner,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
} from '@/components/settings/SettingsLayout';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  holdsStoredPreferences,
  rowLoadFailure,
  standInRowLoad,
  unconfirmedRowLoad,
  type UnconfirmedRowLoad,
} from './stored-preference-reads';

const SECTION_TITLE = 'Feed';
const LABEL = 'Agents add to the Feed';
const HELPER =
  'Agents add and update entries as they work. Turning this off stops them and keeps existing entries.';
const SAVE_ERROR_MESSAGE = "Couldn't save this setting. Try again.";
const SWITCH_ID = 'settings-ledger-agent-recording-switch';

function readRecordingEnabled(
  preferences: Pick<PreferencesData, 'ledgerAgentRecordingEnabled'>,
): boolean {
  return preferences.ledgerAgentRecordingEnabled !== false;
}

export function LedgerAgentRecordingSection(): JSX.Element | null {
  const ledgerEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
  );
  return ledgerEnabled ? (
    <SettingsSection title={SECTION_TITLE}>
      <SettingsGroup>
        <LedgerAgentRecordingRow />
      </SettingsGroup>
    </SettingsSection>
  ) : null;
}

function LedgerAgentRecordingRow(): JSX.Element {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [unconfirmedLoad, setUnconfirmedLoad] =
    useState<UnconfirmedRowLoad | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const enabledRef = useRef<boolean | null>(null);
  const savingRef = useRef(false);
  const loadRef = useRef(0);

  const applyEnabled = useCallback((next: boolean | null): void => {
    enabledRef.current = next;
    setEnabled(next);
  }, []);

  const load = useCallback((): Promise<void> => {
    const started = loadRef.current + 1;
    loadRef.current = started;
    const isOutOfDate = (): boolean =>
      loadRef.current !== started || savingRef.current;
    return window.api
      .loadPreferences()
      .then((preferences) => {
        if (isOutOfDate()) return;
        if (!holdsStoredPreferences(preferences)) {
          setUnconfirmedLoad(standInRowLoad(preferences));
          return;
        }
        applyEnabled(readRecordingEnabled(preferences));
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!isOutOfDate()) setUnconfirmedLoad(unconfirmedRowLoad(error));
      });
  }, [applyEnabled]);

  useEffect(() => {
    let hidden = false;
    setRefreshing(true);
    void load().finally(() => {
      if (!hidden) setRefreshing(false);
    });
    const unsubscribe = window.api.onPreferencesSynced((preferences) => {
      if (savingRef.current || !holdsStoredPreferences(preferences)) return;
      loadRef.current += 1;
      applyEnabled(readRecordingEnabled(preferences));
    });
    return (): void => {
      hidden = true;
      setRefreshing(false);
      loadRef.current += 1;
      unsubscribe();
    };
  }, [applyEnabled, load]);

  const retryLoad = useCallback((): void => {
    setRetrying(true);
    void load().finally(() => setRetrying(false));
  }, [load]);

  const handleToggle = useCallback(
    (next: boolean): void => {
      const previous = enabledRef.current;
      if (previous === null || refreshing || savingRef.current) return;
      applyEnabled(next);
      savingRef.current = true;
      setSaving(true);
      setSaveError(null);
      const fail = (): void => {
        applyEnabled(previous);
        setSaveError(SAVE_ERROR_MESSAGE);
      };
      void window.api
        .savePreferences({ ledgerAgentRecordingEnabled: next })
        .then((preferences) => {
          if (holdsStoredPreferences(preferences)) {
            applyEnabled(readRecordingEnabled(preferences));
          } else {
            fail();
          }
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          fail();
        })
        .finally(() => {
          savingRef.current = false;
          setSaving(false);
        });
    },
    [applyEnabled, refreshing],
  );

  const loadFailure =
    enabled === null && unconfirmedLoad !== null
      ? rowLoadFailure(
          unconfirmedLoad,
          { run: retryLoad, running: retrying },
          'ledger-agent-recording-row-load',
        )
      : null;

  return (
    <SettingsRow
      label={LABEL}
      htmlFor={SWITCH_ID}
      description={
        loadFailure === null ? (
          HELPER
        ) : (
          <SettingsRowFailureText failure={loadFailure} />
        )
      }
      dataTestId="settings-ledger-agent-recording"
      control={
        <>
          {loadFailure === null ? null : (
            <SettingsRowFailureActions failure={loadFailure} />
          )}
          <ToggleSwitch
            id={SWITCH_ID}
            checked={enabled === true}
            busy={(enabled === null && loadFailure === null) || refreshing}
            disabled={enabled === null || refreshing || saving}
            label={LABEL}
            onChange={handleToggle}
            dataTestId="settings-ledger-agent-recording-toggle"
          />
        </>
      }
    >
      <ErrorBanner
        errorSource="ledger-agent-recording-row-save"
        className=""
        error={saveError}
      />
    </SettingsRow>
  );
}
