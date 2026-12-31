import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  UsageDataKey,
  UsageDataPolicySnapshot,
  UsageDataPreferences,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  SettingsButtonRow,
  SettingsMarkLabel,
  USAGE_DATA_ROWS,
  UsageDataRows,
  type UsageDataRowKey,
  type UsageDataRowLocks,
} from '@canopy/ui-shared/components';
import {
  Activity,
  BarChart3,
  BugReportIcon,
  ExternalLink,
  RecordIcon,
  RocketLaunchIcon,
  ShieldCheck,
} from '@canopy/ui-shared/icons/AppIcons';
import { getBrandHostedServicesUrl } from '@/lib/brand';
import { SettingsGroup, SettingsSection } from './SettingsLayout';
import { resolveUsageDataLocks } from './usageDataLocks';

type AssertUsageDataRowParity = UsageDataKey extends UsageDataRowKey
  ? UsageDataRowKey extends UsageDataKey
    ? true
    : never
  : never;
const _usageDataRowParity: AssertUsageDataRowParity = true;
void _usageDataRowParity;

const ROW_MARKS: Partial<Readonly<Record<UsageDataKey, ReactNode>>> = {
  productAnalytics: <BarChart3 size="md" className="shrink-0" />,
  sessionReplay: <RecordIcon size="md" className="shrink-0" />,
  errorReports: <BugReportIcon size="md" className="shrink-0" />,
  activeUseSignal: <Activity size="md" className="shrink-0" />,
  featureFlagIdentity: <RocketLaunchIcon size="md" className="shrink-0" />,
  skillSafetyCheck: <ShieldCheck size="md" className="shrink-0" />,
};

export function UsageDataSection({
  children,
}: {
  readonly children?: ReactNode;
}): JSX.Element {
  const [preferences, setPreferences] = useState<UsageDataPreferences | null>(
    null,
  );
  const [snapshot, setSnapshot] = useState<UsageDataPolicySnapshot | null>(
    null,
  );
  const preferencesRef = useRef<UsageDataPreferences | null>(preferences);
  const hostedServicesUrl = getBrandHostedServicesUrl();

  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);

  const load = useCallback((): (() => void) => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((prefs) => {
        if (!cancelled) {
          setPreferences(prefs.usageData);
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    void window.api.observability
      .getUsageDataPolicy()
      .then((next) => {
        if (!cancelled) {
          setSnapshot(next);
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancel = load();
    const unsubscribePreferences = window.api.onPreferencesChanged(() => {
      cancel();
      cancel = load();
    });
    const unsubscribePolicy = window.api.observability.onUsageDataPolicyChanged(
      (next) => {
        setSnapshot(next);
      },
    );
    return (): void => {
      cancel();
      unsubscribePreferences();
      unsubscribePolicy();
    };
  }, [load]);

  const locks = useMemo(
    (): UsageDataRowLocks<UsageDataKey> => ({
      ...resolveUsageDataLocks(snapshot),
      skillSafetyCheck: null,
    }),
    [snapshot],
  );
  const ready = preferences !== null && snapshot !== null;

  const handleToggle = useCallback(
    (key: UsageDataKey, checked: boolean): void => {
      const previous = preferencesRef.current;
      if (!previous) {
        return;
      }
      const next: UsageDataPreferences = { ...previous, [key]: checked };
      preferencesRef.current = next;
      setPreferences(next);
      void window.api
        .savePreferences({ usageData: { [key]: checked } })
        .catch((error: unknown) => {
          reportClientAppError(error);
          const current = preferencesRef.current;
          if (!checked || !current || current[key] !== checked) return;
          const rolledBack = { ...current, [key]: previous[key] };
          preferencesRef.current = rolledBack;
          setPreferences(rolledBack);
        });
    },
    [],
  );

  const rowLocks: UsageDataRowLocks<UsageDataKey> = {
    ...locks,
    sessionReplay: locks.sessionReplay ?? locks.productAnalytics ?? null,
  };

  return (
    <SettingsSection dataTestId="usage-data-section">
      <SettingsGroup dataTestId="usage-data-controls">
        {hostedServicesUrl ? (
          <SettingsButtonRow
            label={
              <SettingsMarkLabel
                mark={<ExternalLink size="md" className="shrink-0" />}
                title="See everything that leaves your device"
              />
            }
            trailing="open"
            data-testid="usage-data-hosted-services-link"
            onClick={(): void => {
              void window.api.browser.openExternal({ url: hostedServicesUrl });
            }}
          />
        ) : null}
        <UsageDataRows
          rows={USAGE_DATA_ROWS}
          value={preferences}
          locks={rowLocks}
          marks={ROW_MARKS}
          ready={ready}
          onToggle={handleToggle}
          idPrefix="settings-usage-data"
          testIdPrefix="usage-data"
        />
        {children}
      </SettingsGroup>
    </SettingsSection>
  );
}
