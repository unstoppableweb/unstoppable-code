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

export type ConsentDataChoicesSeed = Pick<
  PreferencesData,
  'usageData' | 'telemetrySharing'
>;

const USAGE_DATA_EXTRA_ROWS = [SKILL_SAFETY_CHECK_ROW];

const USAGE_GROUP_DESCRIPTION =
  'Feature usage, performance, and crash reports. Never your code or chats.';

function usageChoicesFrom(
  stored: UsageDataPreferences | undefined,
): Record<UsageDataKey, boolean> {
  return {
    productAnalytics: stored?.productAnalytics ?? true,
    sessionReplay: stored?.sessionReplay ?? true,
    errorReports: stored?.errorReports ?? true,
    activeUseSignal: stored?.activeUseSignal ?? true,
    featureFlagIdentity: stored?.featureFlagIdentity ?? true,
    skillSafetyCheck: stored?.skillSafetyCheck ?? true,
  };
}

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
  readonly sharingAvailable: boolean;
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
  readonly acceptancePatch: (now: string) => PreferencesSavePatch;
  readonly termsPatch: (now: string) => PreferencesSavePatch;
  readonly choicesPatch: (now: string) => PreferencesSavePatch;
  readonly changedPatch: (now: string) => PreferencesSavePatch | null;
  readonly markSaved: () => void;
}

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
      skillSafetyCheck: null,
    }),
    [policy],
  );

  const choicesPatch = (now: string): PreferencesSavePatch =>
    sharingAvailable
      ? {
          dataChoicesConfirmedAt: now,
          usageData: { ...usageChoices },
          telemetrySharing: telemetrySharingFrom(
            activityChoices,
            preferences?.telemetrySharing,
          ),
        }
      : {};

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
