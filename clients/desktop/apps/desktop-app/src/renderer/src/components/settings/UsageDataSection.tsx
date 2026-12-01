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

/**
 * Compile-time guard that the shared row list covers exactly the stored
 * Usage data keys, so a new flow can't ship without a Settings switch.
 */
type AssertUsageDataRowParity = UsageDataKey extends UsageDataRowKey
  ? UsageDataRowKey extends UsageDataKey
    ? true
    : never
  : never;
const _usageDataRowParity: AssertUsageDataRowParity = true;
void _usageDataRowParity;

/**
 * Each Privacy row leads with a mark for what it sends, in the mark column
 * the page's rows share.
 */
const ROW_MARKS: Partial<Readonly<Record<UsageDataKey, ReactNode>>> = {
  productAnalytics: <BarChart3 size="md" className="shrink-0" />,
  sessionReplay: <RecordIcon size="md" className="shrink-0" />,
  errorReports: <BugReportIcon size="md" className="shrink-0" />,
  activeUseSignal: <Activity size="md" className="shrink-0" />,
  featureFlagIdentity: <RocketLaunchIcon size="md" className="shrink-0" />,
  skillSafetyCheck: <ShieldCheck size="md" className="shrink-0" />,
};

/**
 * Settings → Privacy: what leaves this computer. The first row opens the
 * full list of outbound flows; then one switch per outbound flow the product
 * works without, as the first-run card lists them: Usage analytics with
 * Session recordings under it, Error reports, Active use count, Personalized
 * feature rollouts, and Skill safety check. Each switch saves its own flow
 * and no other: every flow is its own choice, so turning one on never turns
 * on another a person turned off. Opt-outs stay off even if saving fails;
 * only opt-ins roll back. `children` are rows the Privacy tab adds to the
 * same box (Share activity).
 *
 * The stored preference always holds the member's own choice. Main resolves
 * the effective policy for the selected workspace context (an organization's
 * prohibitions, or the fail-closed state while the account can't be read) and
 * delivers it here; a prohibited flow renders locked off with a badge naming
 * why, and never saves. Leaving the organization or switching to Personal
 * restores the member's choice, because nothing here rewrites it.
 */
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

  // Each loader returns a cancel function so a superseded response can't
  // overwrite newer state out of order.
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
        // The rows stay disabled until preferences load.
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
        // Keep the last policy shown; the rows stay disabled until one loads.
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancel = load();
    // Main broadcasts `preferencesChanged` when an org re-probe applies, and
    // the policy channel when the selected context or prohibitions change.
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

  // Skill safety check is protective, so no organization lock applies to it.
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
      // Updated now, not after render, so a quick second toggle builds on
      // this one instead of overwriting it.
      preferencesRef.current = next;
      setPreferences(next);
      void window.api
        .savePreferences({ usageData: { [key]: checked } })
        .catch((error: unknown) => {
          reportClientAppError(error);
          // A failed opt-out remains denied. A failed opt-in rolls back only
          // this key, and cannot undo a later opt-out.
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
    // Session recordings are part of product analytics, so they are off
    // wherever an organization turns that off.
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
