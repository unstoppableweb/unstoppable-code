export interface InstallUpdateEmailPreference {
  enabled: boolean;
}

export interface AccountNotificationPreferences {
  pushEnabled: boolean;
  installUpdateEmailsEnabled: boolean;
}

export type AccountNotificationPreferencesPatch =
  Partial<AccountNotificationPreferences>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function parseInstallUpdateEmailPreference(
  value: unknown,
): InstallUpdateEmailPreference | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['enabled'])) return null;
  if (typeof value.enabled !== 'boolean') return null;
  return { enabled: value.enabled };
}

export interface ArtifactShareEmailPreference {
  enabled: boolean;
}

export function parseArtifactShareEmailPreference(
  value: unknown,
): ArtifactShareEmailPreference | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['enabled'])) return null;
  if (typeof value.enabled !== 'boolean') return null;
  return { enabled: value.enabled };
}

export interface DecisionAlertsPreference {
  enabled: boolean;
}

export function parseDecisionAlertsPreference(
  value: unknown,
): DecisionAlertsPreference | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['enabled'])) return null;
  if (typeof value.enabled !== 'boolean') return null;
  return { enabled: value.enabled };
}

export type ArtifactShareEmailPreferenceState =
  | { available: false }
  | { available: true; enabled: boolean };

export function parseArtifactShareEmailPreferenceState(
  value: unknown,
): ArtifactShareEmailPreferenceState | null {
  if (!isPlainRecord(value) || typeof value.available !== 'boolean') {
    return null;
  }
  if (!value.available) {
    return hasOnlyKeys(value, ['available']) ? { available: false } : null;
  }
  if (!hasOnlyKeys(value, ['available', 'enabled'])) return null;
  if (typeof value.enabled !== 'boolean') return null;
  return { available: true, enabled: value.enabled };
}

const ACCOUNT_NOTIFICATION_PREFERENCE_KEYS = [
  'pushEnabled',
  'installUpdateEmailsEnabled',
] as const;

export function parseAccountNotificationPreferences(
  value: unknown,
): AccountNotificationPreferences | null {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ACCOUNT_NOTIFICATION_PREFERENCE_KEYS)
  ) {
    return null;
  }
  if (
    typeof value.pushEnabled !== 'boolean' ||
    typeof value.installUpdateEmailsEnabled !== 'boolean'
  ) {
    return null;
  }
  return {
    pushEnabled: value.pushEnabled,
    installUpdateEmailsEnabled: value.installUpdateEmailsEnabled,
  };
}

export function parseAccountNotificationPreferencesPatch(
  value: unknown,
): AccountNotificationPreferencesPatch | null {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ACCOUNT_NOTIFICATION_PREFERENCE_KEYS)
  ) {
    return null;
  }
  const patch: AccountNotificationPreferencesPatch = {};
  for (const key of ACCOUNT_NOTIFICATION_PREFERENCE_KEYS) {
    if (!(key in value)) continue;
    const field = value[key];
    if (typeof field !== 'boolean') return null;
    patch[key] = field;
  }
  return Object.keys(patch).length === 0 ? null : patch;
}
