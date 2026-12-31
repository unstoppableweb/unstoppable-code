import type {
  OrgProhibitableUsageDataKey,
  UsageDataPolicySnapshot,
} from '@canopy/desktop-shared/types';

export type UsageDataLockMap = Record<
  OrgProhibitableUsageDataKey,
  string | null
>;

export const USAGE_DATA_UNREADABLE_LOCK = 'Off until account loads';

export const USAGE_DATA_PREFERENCES_UNREADABLE_LOCK = 'Off until settings load';

export function resolveUsageDataLocks(
  snapshot: UsageDataPolicySnapshot | null,
): UsageDataLockMap {
  const lockFor = (key: OrgProhibitableUsageDataKey): string | null => {
    const source = snapshot?.prohibitedBy[key];
    if (!source) {
      return null;
    }
    if (source.preferencesUnreadable) {
      return USAGE_DATA_PREFERENCES_UNREADABLE_LOCK;
    }
    return source.organizationName === null
      ? USAGE_DATA_UNREADABLE_LOCK
      : `Turned off by ${source.organizationName}`;
  };
  return {
    productAnalytics: lockFor('productAnalytics'),
    sessionReplay: lockFor('sessionReplay'),
    errorReports: lockFor('errorReports'),
    activeUseSignal: lockFor('activeUseSignal'),
    featureFlagIdentity: lockFor('featureFlagIdentity'),
  };
}
