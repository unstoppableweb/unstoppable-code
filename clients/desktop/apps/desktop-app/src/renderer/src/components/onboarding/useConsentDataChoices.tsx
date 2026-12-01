import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  PreferencesData,
  PreferencesSavePatch,
  TelemetrySharingPreferences,
  UsageDataKey,
  UsageDataPolicySnapshot,
  UsageDataPreferences,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CONSENT_TOS_VERSION } from '@canopy/desktop-shared/constants/consent';
import {
  SKILL_SAFETY_CHECK_ROW,
  USAGE_DATA_GROUP_ROWS,
  type DataChoicesActivityValue,
  type DataChoicesCardProps,
  type UsageDataRowLocks,
} from '@canopy/ui-shared/components';
import { useTelemetrySharingAvailable } from '@/lib/cloud-account';
import { resolveUsageDataLocks } from '@/components/settings/usageDataLocks';

/** The stored choices that seed the "What you share" switches. */
export type ConsentDataChoicesSeed = Pick<
  PreferencesData,
  'usageData' | 'telemetrySharing'
>;

const USAGE_DATA_EXTRA_ROWS = [SKILL_SAFETY_CHECK_ROW];

const USAGE_GROUP_DESCRIPTION =
  'Feature usage, performance, and crash reports. Never your code or chats.';

/** Every Usage data choice, seeded from the stored preferences. */
function usageChoicesFrom(
  stored: UsageDataPreferences | undefined,
): Record<UsageDataKey, boolean> {
  // A missing value seeds on, like a fresh profile's defaults.
  return {
    productAnalytics: stored?.productAnalytics ?? true,
    sessionReplay: stored?.sessionReplay ?? true,
    errorReports: stored?.errorReports ?? true,
    activeUseSignal: stored?.activeUseSignal ?? true,
    featureFlagIdentity: stored?.featureFlagIdentity ?? true,
    skillSafetyCheck: stored?.skillSafetyCheck ?? true,
  };
}

/** Any stored visibility other than `off` reads as on. */
function activityChoicesFrom(
  stored: TelemetrySharingPreferences | undefined,
): DataChoicesActivityValue {
  return {
    metadata: (stored?.metadata ?? 'off') !== 'off',
    plans: (stored?.plans ?? 'off') !== 'off',
    summaries: (stored?.summaries ?? 'off') !== 'off',
    transcripts: (stored?.transcripts ?? 'off') !== 'off',
  };
}

/**
 * The full sharing object to save. A type left on keeps its stored scope; a
 * type switched on shares with the organization, whose delivery rule keeps
 * Personal work private and shares only that organization's own work.
 */
function telemetrySharingFrom(
  choices: DataChoicesActivityValue,
  stored: TelemetrySharingPreferences | undefined,
): TelemetrySharingPreferences {
  const scopeFor = (
    key: keyof DataChoicesActivityValue,
  ): TelemetrySharingPreferences[keyof DataChoicesActivityValue] => {
    if (!choices[key]) {
      return 'off';
    }
    const current = stored?.[key] ?? 'off';
    return current === 'off' ? 'organization' : current;
  };
  return {
    metadata: scopeFor('metadata'),
    plans: scopeFor('plans'),
    summaries: scopeFor('summaries'),
    transcripts: scopeFor('transcripts'),
  };
}

export interface ConsentDataChoices {
  /**
   * False only in a local-only build (a synchronous build-profile fact),
   * where nothing leaves the computer and there are no choices to make.
   */
  readonly sharingAvailable: boolean;
  /**
   * The choices as they stand, for whatever draws them: the Welcome gate's
   * `DataChoicesCard`, or onboarding's own rows (`OnboardingDataChoices`).
   * Draw nothing where sharing isn't available.
   */
  readonly choices: Pick<
    DataChoicesCardProps<UsageDataKey>,
    | 'rows'
    | 'extraRows'
    | 'usageDescription'
    | 'value'
    | 'locks'
    | 'onChange'
    | 'expanded'
    | 'onExpandedChange'
  > & {
    readonly activity: NonNullable<
      DataChoicesCardProps<UsageDataKey>['activity']
    >;
  };
  /**
   * One atomic patch with the terms and the choices, so main never starts a
   * flow on the pre-checked defaults before the choices land. Main derives
   * the declined-at-onboarding flag from this commit.
   */
  readonly acceptancePatch: (now: string) => PreferencesSavePatch;
  /**
   * The terms alone, where the stored choices could not be read: nothing
   * about the choices is saved, so what is stored stays as it is.
   */
  readonly termsPatch: (now: string) => PreferencesSavePatch;
  /**
   * The choices alone, for terms already accepted; empty where sharing
   * isn't available.
   */
  readonly choicesPatch: (now: string) => PreferencesSavePatch;
  /**
   * Only the groups changed since the last `markSaved` (or since the start),
   * or `null` when none was: for a save after the choices were already
   * recorded, so a group left alone keeps whatever is stored now, even if
   * that changed elsewhere (Settings) in the meantime.
   */
  readonly changedPatch: (now: string) => PreferencesSavePatch | null;
  /** The choices as they stand were saved: nothing counts as changed. */
  readonly markSaved: () => void;
}

/**
 * The first-run "What you share" choices (`DataChoicesCard`): seeded from
 * the stored preferences as they are (never from the policy snapshot, which
 * is all off until consent), so a fresh profile starts pre-checked and a
 * recovered one keeps its journaled opt-outs. Organization locks come from
 * main's usage-data policy. Shared by the Welcome gate and split-step
 * onboarding's first step. A seed that arrives after the first render
 * (preferences read later) replaces the switches until the person changes
 * one.
 */
export function useConsentDataChoices(
  preferences: ConsentDataChoicesSeed | null,
): ConsentDataChoices {
  const sharingAvailable = useTelemetrySharingAvailable();
  const [customizing, setCustomizing] = useState(false);
  const [usageChoices, setUsageChoices] = useState<
    Readonly<Record<UsageDataKey, boolean>>
  >(() => usageChoicesFrom(preferences?.usageData));
  const [activityChoices, setActivityChoices] =
    useState<DataChoicesActivityValue>(() =>
      activityChoicesFrom(preferences?.telemetrySharing),
    );
  const [policy, setPolicy] = useState<UsageDataPolicySnapshot | null>(null);
  const touched = useRef(false);
  const changed = useRef({ usage: false, activity: false });
  const seeded = useRef(preferences);
  useEffect(() => {
    if (preferences === seeded.current || touched.current) return;
    seeded.current = preferences;
    setUsageChoices(usageChoicesFrom(preferences?.usageData));
    setActivityChoices(activityChoicesFrom(preferences?.telemetrySharing));
  }, [preferences]);

  useEffect(() => {
    if (!sharingAvailable) {
      return undefined;
    }
    let cancelled = false;
    // Locks only; the choices stay usable while this loads, and a failed
    // read means no locks.
    void window.api.observability
      .getUsageDataPolicy()
      .then((next) => {
        if (!cancelled) {
          setPolicy(next);
        }
      })
      .catch((readError: unknown) => {
        reportClientAppError(readError);
      });
    return (): void => {
      cancelled = true;
    };
  }, [sharingAvailable]);

  const locks = useMemo(
    (): UsageDataRowLocks<UsageDataKey> => ({
      ...resolveUsageDataLocks(policy),
      // Protective, so no organization lock applies to it.
      skillSafetyCheck: null,
    }),
    [policy],
  );

  const choicesPatch = (now: string): PreferencesSavePatch =>
    sharingAvailable
      ? {
          dataChoicesConfirmedAt: now,
          // The full set on purpose: every switch is an explicit choice,
          // even one left at its pre-checked value.
          usageData: { ...usageChoices },
          telemetrySharing: telemetrySharingFrom(
            activityChoices,
            preferences?.telemetrySharing,
          ),
        }
      : // Local-only build: the usage-data flows have nothing to reach
        // (PostHog, LaunchDarkly, the cloud and update URLs are blanked at
        // build time; docs/local-only-build.md), so accepting with the
        // stored defaults sends nothing, as before the gate had choices.
        {};

  return {
    sharingAvailable,
    choices: {
      rows: USAGE_DATA_GROUP_ROWS,
      extraRows: USAGE_DATA_EXTRA_ROWS,
      usageDescription: USAGE_GROUP_DESCRIPTION,
      value: usageChoices,
      locks,
      onChange: (next): void => {
        touched.current = true;
        changed.current.usage = true;
        setUsageChoices(next);
      },
      activity: {
        value: activityChoices,
        onChange: (next): void => {
          touched.current = true;
          changed.current.activity = true;
          setActivityChoices(next);
        },
      },
      expanded: customizing,
      onExpandedChange: setCustomizing,
    },
    acceptancePatch: (now) => ({
      legalConsentAcceptedAt: now,
      legalConsentTosVersion: CONSENT_TOS_VERSION,
      ...choicesPatch(now),
    }),
    termsPatch: (now) => ({
      legalConsentAcceptedAt: now,
      legalConsentTosVersion: CONSENT_TOS_VERSION,
    }),
    choicesPatch,
    changedPatch: (now) => {
      const { usage, activity } = changed.current;
      if (!sharingAvailable || (!usage && !activity)) return null;
      const full = choicesPatch(now);
      return {
        dataChoicesConfirmedAt: full.dataChoicesConfirmedAt,
        // Only the keys the usage switch sets, its rows' sub-rows (Session
        // recordings) included: one it never sets (Skill safety check)
        // keeps what is stored, which Settings may have changed.
        ...(usage
          ? {
              usageData: Object.fromEntries(
                USAGE_DATA_GROUP_ROWS.flatMap((row) => [
                  row,
                  ...(row.children ?? []),
                ]).map((row) => [row.key, usageChoices[row.key]]),
              ),
            }
          : {}),
        ...(activity ? { telemetrySharing: full.telemetrySharing } : {}),
      };
    },
    markSaved: (): void => {
      changed.current = { usage: false, activity: false };
    },
  };
}
