import { useEffect, useId, type JSX } from 'react';
import { ToggleSwitch, ErrorBanner } from '@canopy/ui-shared/components';
import {
  ensureLabsExperimentsSubscription,
  setLabsExperimentChoice,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { SettingsRow } from './SettingsLayout';

const LABEL = 'Chat activity card';

/**
 * Settings › Labs › Chat activity card: the `activity-card` Labs experiment.
 * The account's Labs service stays its writer, so the choice follows the
 * account. Hidden while main does not list the experiment.
 */
export function ActivityCardSettingsRow(): JSX.Element | null {
  const toggleId = useId();
  const snapshot = useLabsExperimentsStore((state) => state.snapshot);
  const pending = useLabsExperimentsStore((state) => state.pending);
  const error = useLabsExperimentsStore(
    (state) => state.errors['activity-card'],
  );
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  const entry = snapshot?.experiments.find(
    (experiment) => experiment.id === 'activity-card',
  );
  if (snapshot?.ready && entry && !entry.listed) return null;
  const saving = Object.prototype.hasOwnProperty.call(pending, 'activity-card');
  const enabled = saving
    ? pending['activity-card'] === true
    : entry?.enabled === true;
  return (
    <SettingsRow
      label={LABEL}
      htmlFor={toggleId}
      description="Show Activity beside the chat and keep new chats in the main chat group."
      dataTestId="settings-activity-card-row"
      control={
        <ToggleSwitch
          id={toggleId}
          checked={enabled}
          disabled={
            !snapshot?.ready || !snapshot.choicesReady || !entry || saving
          }
          onChange={(next) => {
            void setLabsExperimentChoice('activity-card', next);
          }}
          dataTestId="settings-activity-card-toggle"
          label={LABEL}
          busy={saving}
        />
      }
    >
      <ErrorBanner
        errorSource="activity-card-settings-row"
        error={error}
        className=""
      />
    </SettingsRow>
  );
}
