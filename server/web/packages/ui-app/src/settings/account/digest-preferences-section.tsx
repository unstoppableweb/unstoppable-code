'use client';

import { settingsRowFailureCopy } from '../errors';
import { useId, type JSX } from 'react';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import {
  SettingsRowFailureActions,
  SettingsRowFailureText,
  type SettingsRowFailure,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowsRow,
  SettingsSelect,
  SettingsSwitchWithChoice,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { HistoryIcon, MailIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useSettingsRouter } from '../host';
import { type DigestPreferencesController } from '../digests/digest-preferences-card';
import {
  DEFAULT_DIGEST_PREFERENCES,
  DIGEST_CADENCES,
  type DigestPreferencesValue,
} from '../digests/digest-format';

type DigestCadenceField = (typeof DIGEST_CADENCES)[number]['field'];

const CADENCE_OPTIONS = DIGEST_CADENCES.map((cadence) => ({
  value: cadence.field,
  label: cadence.label,
  testId: `account-work-digest-cadence-${cadence.field}`,
}));

const DEFAULT_CADENCE: DigestCadenceField = 'weekly';

function shownCadence(
  preferences: DigestPreferencesValue,
): DigestCadenceField | null {
  return (
    DIGEST_CADENCES.find((cadence) => preferences[cadence.field])?.field ?? null
  );
}

function isCadenceField(value: string): value is DigestCadenceField {
  return DIGEST_CADENCES.some((cadence) => cadence.field === value);
}

function withOneCadence(
  preferences: DigestPreferencesValue,
  cadence: DigestCadenceField | null,
): DigestPreferencesValue {
  return {
    ...preferences,
    daily: cadence === 'daily',
    weekly: cadence === 'weekly',
    monthly: cadence === 'monthly',
    weeklyAnchorDay: DEFAULT_DIGEST_PREFERENCES.weeklyAnchorDay,
    monthlyAnchorDay: DEFAULT_DIGEST_PREFERENCES.monthlyAnchorDay,
  };
}

export interface WorkDigestRowsProps {
  readonly digest: DigestPreferencesController;
}

export function WorkDigestRows({ digest }: WorkDigestRowsProps): JSX.Element {
  const router = useSettingsRouter();
  const switchId = useId();
  const { preferences, resolved, savingField, error } = digest;
  const cadence = shownCadence(preferences);
  const on = resolved && cadence !== null;
  const locked = savingField !== null || !resolved;

  const choose = (next: DigestCadenceField | null): void => {
    void digest.save(withOneCadence(preferences, next), 'cadence');
  };
  const failure: SettingsRowFailure | null =
    error === null || error === undefined
      ? null
      : {
          message: settingsRowFailureCopy(error.copy),
          errorSource: 'work-digest-row',
          details: error.details,
          onRetry: error.retryLoad === true ? digest.retryLoad : undefined,
        };

  return (
    <>
      <SettingsRowsRow
        label={
          <SettingsMarkLabel
            mark={<MailIcon size="md" className="shrink-0" />}
            title="Work digest"
            subtitle={
              failure === null ? (
                'A summary of your recent work.'
              ) : (
                <SettingsRowFailureText failure={failure} />
              )
            }
          />
        }
        htmlFor={switchId}
        dataTestId="account-work-digest"
        control={
          <>
            {failure === null ? null : (
              <SettingsRowFailureActions failure={failure} />
            )}
            <SettingsSwitchWithChoice
              choice={
                on ? (
                  <SettingsSelect
                    appearance="quiet"
                    options={CADENCE_OPTIONS}
                    value={cadence}
                    disabled={locked}
                    aria-label="How often the work digest comes"
                    data-testid="account-work-digest-cadence"
                    onValueChange={(value) => {
                      if (isCadenceField(value)) choose(value);
                    }}
                  />
                ) : undefined
              }
            >
              <ToggleSwitch
                id={switchId}
                checked={on}
                busy={!resolved}
                disabled={locked}
                label="Work digest"
                dataTestId="account-work-digest-toggle"
                onChange={(next) => choose(next ? DEFAULT_CADENCE : null)}
              />
            </SettingsSwitchWithChoice>
          </>
        }
      />
      <SettingsButtonRow
        trailing="open"
        label={
          <SettingsMarkLabel
            mark={<HistoryIcon size="md" className="shrink-0" />}
            title="Past digests"
            subtitle="Read the digests you already got."
          />
        }
        data-testid="account-view-digests-link"
        onClick={() =>
          router.push(
            settingsRouteToPath({ scope: 'account', page: 'digests' }),
          )
        }
      />
    </>
  );
}
