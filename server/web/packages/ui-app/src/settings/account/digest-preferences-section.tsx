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
import { SettingsLink, useSettingsBrand, useSettingsRouter } from '../host';
import { ACCOUNT_DIGEST_OWNER } from '../digests/digest-api';
import {
  DigestPreferencesCard,
  type DigestPreferencesController,
} from '../digests/digest-preferences-card';
import {
  DEFAULT_DIGEST_PREFERENCES,
  DIGEST_CADENCES,
  digestPreferencesDescription,
  type DigestPreferencesValue,
} from '../digests/digest-format';

/** One of the three cadences, by its field on the preferences payload. */
type DigestCadenceField = (typeof DIGEST_CADENCES)[number]['field'];

const CADENCE_OPTIONS = DIGEST_CADENCES.map((cadence) => ({
  value: cadence.field,
  label: cadence.label,
  testId: `account-work-digest-cadence-${cadence.field}`,
}));

/** What turning the digest on picks when no cadence was on before. */
const DEFAULT_CADENCE: DigestCadenceField = 'weekly';

/**
 * The cadence the row shows: the first one that is on, in the order Daily,
 * Weekly, Monthly. Today's preferences allow several at once; the row offers
 * one, so the shortest period that is on stands for them.
 */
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

/**
 * The preferences with only `cadence` on (or none). The anchor days go back
 * to their defaults, Monday and the 1st: the row has no day picker, so a
 * weekly digest arrives on Monday.
 */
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
  /** The account's digest preferences, read by the section that holds them. */
  readonly digest: DigestPreferencesController;
}

/**
 * The account's work digest in the Notifications page's Email box: one
 * switch for whether it comes, with a quiet Daily / Weekly / Monthly
 * dropdown beside it while it is on, then a row that opens the digests
 * already sent. Choosing a cadence turns the other two off. Render it only
 * once the preferences have loaded and the surface exists.
 */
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
  // The failure takes the subtitle's place, with its actions beside the
  // switch.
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
                // Only a server-read value paints as on, so the switch cannot
                // claim a preference not read yet.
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

/**
 * The viewer's own work-digest cadence card with its three toggles and
 * anchor days, plus a way into the archive. The Notifications page now shows
 * the single {@link WorkDigestRows} row instead; this card stays for the web
 * re-export that still names it.
 *
 * Renders nothing while `canopy-digests-enabled` is off — the card resolves
 * that from the API's 404 rather than from a threaded prop, so the flag has one
 * server-side source of truth.
 */
export function DigestPreferencesSection(): JSX.Element {
  const brand = useSettingsBrand();

  return (
    <DigestPreferencesCard
      owner={ACCOUNT_DIGEST_OWNER}
      title="Work digests"
      description={digestPreferencesDescription({
        kind: 'account',
        productName: brand.displayName,
      })}
      testIdPrefix="account"
      footer={
        <SettingsLink
          href="/account/digests"
          data-testid="account-view-digests-link"
          className="text-s font-medium fg-accent hover:underline"
        >
          View past digests
        </SettingsLink>
      }
    />
  );
}
