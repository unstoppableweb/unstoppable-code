export const USAGE_DATA_KEYS = [
  'productAnalytics',
  'sessionReplay',
  'errorReports',
  'activeUseSignal',
  'featureFlagIdentity',
  'skillSafetyCheck',
] as const;

export type UsageDataKey = (typeof USAGE_DATA_KEYS)[number];

export const ORG_PROHIBITABLE_USAGE_DATA_KEYS = [
  'productAnalytics',
  'sessionReplay',
  'errorReports',
  'activeUseSignal',
  'featureFlagIdentity',
] as const satisfies readonly UsageDataKey[];

export type OrgProhibitableUsageDataKey =
  (typeof ORG_PROHIBITABLE_USAGE_DATA_KEYS)[number];

export type UsageDataPreferences = Record<UsageDataKey, boolean>;

export interface UsageDataProhibitionSource {
  organizationName: string | null;
  preferencesUnreadable?: true;
}

export interface UsageDataPolicySnapshot {
  preferences: UsageDataPreferences;
  effective: UsageDataPreferences;
  prohibitedBy: Partial<
    Record<OrgProhibitableUsageDataKey, UsageDataProhibitionSource>
  >;
  consentPending?: true;
}
