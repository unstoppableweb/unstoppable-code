import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import type {
  CloudDigestPreferences,
  CloudDigestPreferencesState,
} from '@canopy/desktop-shared/types';
import {
  DEFAULT_DIGEST_PREFERENCES,
  DIGEST_DAILY_DESCRIPTION,
  DIGEST_WEEKDAY_LABELS,
  digestMonthlyDescription,
  digestOrdinalDay,
  digestPreferencesDescription,
  digestWeeklyDescription,
} from '@canopy/protocol/digests';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import {
  Button,
  InlineMeasuredSkeleton,
  SettingsSelect,
  ToggleSwitch,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { brandText } from '@/lib/brand';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  SettingsDescriptionLoading,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsSubRow,
} from './SettingsLayout';

type CadenceField = 'daily' | 'weekly' | 'monthly';

type AnchorField = 'weeklyAnchorDay' | 'monthlyAnchorDay';

const WEEKLY_ANCHOR_OPTIONS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];
const MONTHLY_ANCHOR_OPTIONS: readonly number[] = Array.from(
  { length: 31 },
  (_, index) => index + 1,
);

const WEEKLY_ANCHOR_SELECT_OPTIONS: readonly SettingsSelectOption[] =
  WEEKLY_ANCHOR_OPTIONS.map((day) => ({
    value: String(day),
    label: DIGEST_WEEKDAY_LABELS[day - 1],
  }));

const MONTHLY_ANCHOR_SELECT_OPTIONS: readonly SettingsSelectOption[] =
  MONTHLY_ANCHOR_OPTIONS.map((day) => ({
    value: String(day),
    label: digestOrdinalDay(day),
  }));

const CADENCES: ReadonlyArray<{
  field: CadenceField;
  label: string;
  anchorField: AnchorField | null;
  describe: (preferences: CloudDigestPreferences) => string;
}> = [
  {
    field: 'daily',
    label: 'Daily',
    anchorField: null,
    describe: () => DIGEST_DAILY_DESCRIPTION,
  },
  {
    field: 'weekly',
    label: 'Weekly',
    anchorField: 'weeklyAnchorDay',
    describe: (preferences) =>
      digestWeeklyDescription(preferences.weeklyAnchorDay),
  },
  {
    field: 'monthly',
    label: 'Monthly',
    anchorField: 'monthlyAnchorDay',
    describe: (preferences) =>
      digestMonthlyDescription(preferences.monthlyAnchorDay),
  },
];

export function CloudDigestSettings(): JSX.Element | null {
  const [state, setState] = useState<CloudDigestPreferencesState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadCloudDigestPreferences()
      .then((next) => {
        if (cancelled) return;
        setState(next);
        setError(
          next.available && !next.resolved
            ? { error: 'Could not load digest settings.' }
            : null,
        );
      })
      .catch((caught: unknown) => {
        reportClientAppError(caught);
        if (!cancelled) {
          setState({
            available: false,
            resolved: true,
            preferences: DEFAULT_DIGEST_PREFERENCES,
          });
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  const persist = useCallback(
    async (next: CloudDigestPreferences): Promise<void> => {
      if (!state || !state.resolved) return;
      setState({ available: true, resolved: true, preferences: next });
      setSaving(true);
      setError(null);
      const previous = state;
      try {
        const result = await window.api.saveCloudDigestPreferences(next);
        if (!mounted.current) return;
        if (!result.available) {
          setState(result);
          return;
        }
        if (result.resolved) {
          setState(result);
        } else {
          setState(previous);
          setError({ error: 'Could not save digest settings.' });
        }
      } catch (caught: unknown) {
        const appError = toAppError(resolveClientAppError(caught));
        if (!mounted.current) return;
        setState(previous);
        if (appError)
          setError(inlineFailure(appError, 'Could not save digest settings.'));
      } finally {
        setSaving(false);
      }
    },
    [state],
  );

  const handleToggle = useCallback(
    (field: CadenceField): void => {
      if (!state) return;
      void persist({
        ...state.preferences,
        [field]: !state.preferences[field],
      });
    },
    [persist, state],
  );

  const handleAnchorChange = useCallback(
    (field: AnchorField, rawValue: string): void => {
      if (!state) return;
      const parsed = Number.parseInt(rawValue, 10);
      if (!Number.isInteger(parsed)) return;
      void persist({ ...state.preferences, [field]: parsed });
    },
    [persist, state],
  );

  const handleOpenDigests = useCallback((): void => {
    void window.api
      .openAuthenticatedCloudPage('/account/digests')
      .then((opened) => {
        if (!opened && mounted.current) {
          setError({ error: 'Could not open digests in your browser.' });
        }
      })
      .catch((caught: unknown) => {
        const appError = toAppError(resolveClientAppError(caught));
        if (appError && mounted.current) {
          setError(
            inlineFailure(appError, 'Could not open digests in your browser.'),
          );
        }
      });
  }, []);

  const handleRetry = useCallback((): void => {
    setError(null);
    void window.api
      .loadCloudDigestPreferences()
      .then((next) => {
        if (!mounted.current) return;
        setState(next);
        setError(
          next.available && !next.resolved
            ? { error: 'Could not load digest settings.' }
            : null,
        );
      })
      .catch((caught: unknown) => {
        const appError = toAppError(resolveClientAppError(caught));
        if (appError && mounted.current)
          setError(inlineFailure(appError, 'Could not load digest settings.'));
      });
  }, []);

  if (!state || !state.available) return null;

  const unresolved = !state.resolved;
  const retrying = unresolved && error === null;

  return (
    <SettingsSection
      title="Work digests"
      description={
        <>
          {digestPreferencesDescription({
            kind: 'account',
            productName: brandText.appName,
          })}{' '}
          Applies everywhere you are signed in to {brandText.serverName}.
        </>
      }
      dataTestId="settings-cloud-digests"
    >
      <DesktopErrorBanner
        errorSource="cloud-digests-error"
        className=""
        error={error?.error}
        {...(error?.details === undefined ? {} : { details: error.details })}
        testId="cloud-digests-error"
        {...(unresolved ? { onRetry: handleRetry } : {})}
      />

      <SettingsGroup>
        {CADENCES.map((cadence) => {
          const toggleId = `cloud-digest-toggle-${cadence.field}`;
          const anchorId = `cloud-digest-anchor-${cadence.field}`;
          const anchorField = cadence.anchorField;
          return (
            <SettingsRow
              key={cadence.field}
              label={cadence.label}
              htmlFor={unresolved ? undefined : toggleId}
              description={
                retrying ? (
                  <SettingsDescriptionLoading />
                ) : unresolved ? (
                  <InlineMeasuredSkeleton pulse={false}>
                    {cadence.describe(DEFAULT_DIGEST_PREFERENCES)}
                  </InlineMeasuredSkeleton>
                ) : (
                  cadence.describe(state.preferences)
                )
              }
              control={
                unresolved ? null : (
                  <ToggleSwitch
                    id={toggleId}
                    label={cadence.label}
                    checked={state.preferences[cadence.field]}
                    disabled={saving}
                    dataTestId={`cloud-digest-toggle-${cadence.field}`}
                    onChange={() => {
                      handleToggle(cadence.field);
                    }}
                  />
                )
              }
            >
              {anchorField ? (
                <SettingsSubRow
                  label={
                    anchorField === 'weeklyAnchorDay' ? 'Day' : 'Day of month'
                  }
                  htmlFor={anchorId}
                  control={
                    <SettingsSelect
                      id={anchorId}
                      options={
                        anchorField === 'weeklyAnchorDay'
                          ? WEEKLY_ANCHOR_SELECT_OPTIONS
                          : MONTHLY_ANCHOR_SELECT_OPTIONS
                      }
                      value={String(
                        unresolved
                          ? DEFAULT_DIGEST_PREFERENCES[anchorField]
                          : state.preferences[anchorField],
                      )}
                      disabled={
                        saving ||
                        unresolved ||
                        !state.preferences[cadence.field]
                      }
                      data-testid={`cloud-digest-anchor-${cadence.field}`}
                      onValueChange={(next) => {
                        handleAnchorChange(anchorField, next);
                      }}
                    />
                  }
                />
              ) : null}
            </SettingsRow>
          );
        })}
        <SettingsRow
          label="Past digests"
          description="Read the digests you've received."
          control={
            <Button
              size="compact"
              variant="secondary"
              onClick={handleOpenDigests}
              data-testid="cloud-digests-view-link"
            >
              View in browser
            </Button>
          }
        />
      </SettingsGroup>
    </SettingsSection>
  );
}
