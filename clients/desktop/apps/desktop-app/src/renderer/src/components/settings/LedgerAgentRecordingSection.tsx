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

/**
 * On unless the user turned it off. Main always normalizes the preference to
 * a boolean; reading a missing value as on keeps the documented default.
 */
function readRecordingEnabled(
  preferences: Pick<PreferencesData, 'ledgerAgentRecordingEnabled'>,
): boolean {
  return preferences.ledgerAgentRecordingEnabled !== false;
}

/**
 * Settings → General → "Agents add to the Feed" (Agent Ledger decision LD09).
 *
 * Hidden while `canopy-ledger-enabled` is off, so nothing about the Ledger
 * shows before its rollout. The switch persists
 * `PreferencesData.ledgerAgentRecordingEnabled`, which decides whether new
 * chat sessions are offered the Ledger tools and recording prompt. Turning it
 * off never removes existing entries.
 */
export function LedgerAgentRecordingSection(): JSX.Element | null {
  const ledgerEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
  );
  // The row owns the preference reads, so nothing is loaded while hidden.
  return ledgerEnabled ? (
    <SettingsSection title={SECTION_TITLE}>
      <SettingsGroup>
        <LedgerAgentRecordingRow />
      </SettingsGroup>
    </SettingsSection>
  ) : null;
}

function LedgerAgentRecordingRow(): JSX.Element {
  // Null until the host has said what is stored: the switch then draws off
  // and takes no change. A value made up here would read as the person's
  // saved choice.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  // The read that left `enabled` null; shown only while it is.
  const [unconfirmedLoad, setUnconfirmedLoad] =
    useState<UnconfirmedRowLoad | null>(null);
  const [retrying, setRetrying] = useState(false);
  // The read of this showing is still out: the value drawn is the one kept
  // from the showing before.
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const enabledRef = useRef<boolean | null>(null);
  // While a save is in flight its result is authoritative: an earlier read or
  // a broadcast must not repaint the switch underneath it.
  const savingRef = useRef(false);
  // The reads started here: only the newest one's answer is used.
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
        // Stand-ins are no answer. Shown as a failed read only while nothing
        // was ever read; a page shown again keeps the value the host gave.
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
    // Settings keeps this page mounted while another is shown, and runs this
    // again when it comes back. The page heard no broadcast meanwhile, so
    // the switch waits for this read.
    let hidden = false;
    setRefreshing(true);
    void load().finally(() => {
      if (!hidden) setRefreshing(false);
    });
    // Follows a choice saved from another window while Settings stays open.
    const unsubscribe = window.api.onPreferencesSynced((preferences) => {
      if (savingRef.current || !holdsStoredPreferences(preferences)) return;
      // A read still out was asked before this value was saved.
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
      // Main merges this one field into the saved preferences.
      void window.api
        .savePreferences({ ledgerAgentRecordingEnabled: next })
        .then((preferences) => {
          // A marked reply holds stand-ins: the save is not confirmed.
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
