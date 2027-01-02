import {
  ORG_PROHIBITABLE_USAGE_DATA_KEYS,
  USAGE_DATA_KEYS,
  type OrgProhibitableUsageDataKey,
  type PreferencesData,
  type UsageDataKey,
  type UsageDataPolicySnapshot,
  type UsageDataPreferences,
} from '@canopy/desktop-shared/types';
import { hasAcceptedLegalConsent } from '@canopy/desktop-shared/lib/legal-consent';
import type { OrgUsageDataProhibition } from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { allowsAutomaticCall } from '../local-only/policy';

export type UsageDataProhibitionState =
  | ReadonlyMap<string, OrgUsageDataProhibition>
  | 'unreadable';

export type UsageDataPreferencesState = UsageDataPreferences | 'unreadable';

export interface UsageDataConsentState {
  readonly accepted: boolean;
  readonly analyticsDeclinedAtOnboarding: boolean;
}

export const PENDING_USAGE_DATA_CONSENT: UsageDataConsentState = {
  accepted: false,
  analyticsDeclinedAtOnboarding: false,
};

export function usageDataConsentStateOf(
  preferences: Pick<
    PreferencesData,
    'legalConsentAcceptedAt' | 'usageAnalyticsDeclinedAtOnboarding'
  >,
): UsageDataConsentState {
  return {
    accepted: hasAcceptedLegalConsent(preferences),
    analyticsDeclinedAtOnboarding:
      preferences.usageAnalyticsDeclinedAtOnboarding === true,
  };
}

export interface UsageDataPolicy {
  getEffectiveUsageDataPolicy(): UsageDataPreferences;
  getUsageDataPolicySnapshot(): UsageDataPolicySnapshot;
  hasWorkspaceContext(): boolean;
  isOrganizationPolicyUnreadable(): boolean;
  isConsentPending(): boolean;
  wasAnalyticsDeclinedAtOnboarding(): boolean;
  allowsForOrganization(
    key: OrgProhibitableUsageDataKey,
    ownerOrganizationId: string | undefined,
  ): boolean;
  subscribe(
    listener: (snapshot: UsageDataPolicySnapshot) => void,
    options?: { includeErrorReportsPreference?: boolean },
  ): () => void;
  setPreferences(preferences: UsageDataPreferencesState): void;
  setStored(
    preferences: UsageDataPreferencesState,
    consent: UsageDataConsentState,
  ): void;
  setProhibitionsByOrganization(state: UsageDataProhibitionState): boolean;
  setWorkspaceContext(context: WorkspaceContext): void;
  settleWithoutContext(): void;
  whenSettled(): Promise<void>;
}

export const USAGE_DATA_POLICY_SETTLE_TIMEOUT_MS = 10_000;

export function defaultUsageDataPreferences(): UsageDataPreferences {
  return {
    productAnalytics: true,
    sessionReplay: true,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  };
}

function resolveProhibitedBy(
  preferences: UsageDataPreferencesState,
  prohibitions: UsageDataProhibitionState,
  context: WorkspaceContext | null,
): UsageDataPolicySnapshot['prohibitedBy'] {
  const prohibitedBy: UsageDataPolicySnapshot['prohibitedBy'] = {};
  if (preferences === 'unreadable') {
    for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
      prohibitedBy[key] = {
        organizationName: null,
        preferencesUnreadable: true,
      };
    }
    return prohibitedBy;
  }
  if (prohibitions === 'unreadable') {
    for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
      prohibitedBy[key] = { organizationName: null };
    }
    return prohibitedBy;
  }
  if (context === null) {
    for (const entry of prohibitions.values()) {
      for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
        if (entry.prohibited[key] && !prohibitedBy[key]) {
          prohibitedBy[key] = { organizationName: entry.organizationName };
        }
      }
    }
    return prohibitedBy;
  }
  if (context.kind === 'personal') return prohibitedBy;
  const organizationId = normalizeUuid(context.organizationId);
  const entry = organizationId ? prohibitions.get(organizationId) : undefined;
  if (!entry) return prohibitedBy;
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    if (entry.prohibited[key]) {
      prohibitedBy[key] = { organizationName: entry.organizationName };
    }
  }
  return prohibitedBy;
}

function isPending(
  preferences: UsageDataPreferencesState,
  consent: UsageDataConsentState,
): boolean {
  return preferences !== 'unreadable' && !consent.accepted;
}

function buildSnapshot(
  preferences: UsageDataPreferencesState,
  consent: UsageDataConsentState,
  prohibitions: UsageDataProhibitionState,
  context: WorkspaceContext | null,
): UsageDataPolicySnapshot {
  const prohibitedBy = resolveProhibitedBy(preferences, prohibitions, context);
  const stored =
    preferences === 'unreadable' ? defaultUsageDataPreferences() : preferences;
  const effective = { ...stored };
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    if (prohibitedBy[key]) effective[key] = false;
  }
  if (!allowsAutomaticCall('telemetry.active-use-signal')) {
    effective.activeUseSignal = false;
  }
  const consentPending = isPending(preferences, consent);
  if (consentPending) {
    for (const key of USAGE_DATA_KEYS) effective[key] = false;
  }
  return {
    preferences: { ...stored },
    effective,
    prohibitedBy,
    ...(consentPending ? { consentPending: true as const } : {}),
  };
}

function sameSnapshotPolicy(
  left: UsageDataPolicySnapshot,
  right: UsageDataPolicySnapshot,
): boolean {
  return (
    left.consentPending === right.consentPending &&
    USAGE_DATA_KEYS.every(
      (key) => left.effective[key] === right.effective[key],
    ) &&
    ORG_PROHIBITABLE_USAGE_DATA_KEYS.every((key) => {
      const a = left.prohibitedBy[key];
      const b = right.prohibitedBy[key];
      return a === undefined
        ? b === undefined
        : b !== undefined &&
            a.organizationName === b.organizationName &&
            a.preferencesUnreadable === b.preferencesUnreadable;
    })
  );
}

export function createUsageDataPolicy(options?: {
  preferences?: UsageDataPreferencesState;
  consent?: UsageDataConsentState;
  prohibitions?: UsageDataProhibitionState;
  settleTimeoutMs?: number;
}): UsageDataPolicy {
  let preferences: UsageDataPreferencesState =
    options?.preferences ?? defaultUsageDataPreferences();
  let consent: UsageDataConsentState =
    options?.consent ?? PENDING_USAGE_DATA_CONSENT;
  let prohibitions: UsageDataProhibitionState =
    options?.prohibitions ?? new Map();
  let context: WorkspaceContext | null = null;
  let snapshot = buildSnapshot(preferences, consent, prohibitions, context);
  const listeners = new Map<
    (snapshot: UsageDataPolicySnapshot) => void,
    boolean
  >();

  let resolveSettled: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const settleTimer = setTimeout(
    () => resolveSettled(),
    options?.settleTimeoutMs ?? USAGE_DATA_POLICY_SETTLE_TIMEOUT_MS,
  );
  settleTimer.unref?.();
  const settle = (): void => {
    clearTimeout(settleTimer);
    resolveSettled();
  };

  let lastDeclined = consent.analyticsDeclinedAtOnboarding;
  const recompute = (): boolean => {
    const next = buildSnapshot(preferences, consent, prohibitions, context);
    const declinedChanged =
      lastDeclined !== consent.analyticsDeclinedAtOnboarding;
    lastDeclined = consent.analyticsDeclinedAtOnboarding;
    const changed = !sameSnapshotPolicy(snapshot, next) || declinedChanged;
    const errorReportsPreferenceChanged =
      snapshot.preferences.errorReports !== next.preferences.errorReports;
    snapshot = next;
    if (!changed && !errorReportsPreferenceChanged) return false;
    for (const [listener, includeErrorReportsPreference] of Array.from(
      listeners,
    )) {
      if (!changed && !includeErrorReportsPreference) continue;
      try {
        listener(next);
      } catch {}
    }
    return changed;
  };

  return {
    getEffectiveUsageDataPolicy: () => ({ ...snapshot.effective }),
    hasWorkspaceContext: () => context !== null,
    isOrganizationPolicyUnreadable: () => prohibitions === 'unreadable',
    isConsentPending: () => snapshot.consentPending === true,
    wasAnalyticsDeclinedAtOnboarding: () =>
      consent.analyticsDeclinedAtOnboarding,
    allowsForOrganization(key, ownerOrganizationId): boolean {
      if (!snapshot.effective[key]) return false;
      if (prohibitions === 'unreadable') return false;
      const owner =
        ownerOrganizationId === undefined
          ? null
          : normalizeUuid(ownerOrganizationId);
      return !(owner && prohibitions.get(owner)?.prohibited[key] === true);
    },
    getUsageDataPolicySnapshot: () => ({
      preferences: { ...snapshot.preferences },
      effective: { ...snapshot.effective },
      prohibitedBy: { ...snapshot.prohibitedBy },
      ...(snapshot.consentPending ? { consentPending: true as const } : {}),
    }),
    subscribe(listener, options): () => void {
      listeners.set(listener, options?.includeErrorReportsPreference === true);
      return (): void => {
        listeners.delete(listener);
      };
    },
    setPreferences(next): void {
      preferences = next === 'unreadable' ? next : { ...next };
      recompute();
    },
    setStored(nextPreferences, nextConsent): void {
      preferences =
        nextPreferences === 'unreadable'
          ? nextPreferences
          : { ...nextPreferences };
      consent = { ...nextConsent };
      recompute();
    },
    setProhibitionsByOrganization(next): boolean {
      prohibitions = next;
      return recompute();
    },
    setWorkspaceContext(next): void {
      context = next;
      recompute();
      settle();
    },
    settleWithoutContext(): void {
      settle();
    },
    whenSettled: () => settled,
  };
}

let singleton: UsageDataPolicy | null = null;

export function initializeUsageDataPolicy(
  preferences: UsageDataPreferencesState,
  consent: UsageDataConsentState,
  prohibitions: UsageDataProhibitionState,
): UsageDataPolicy {
  if (singleton) {
    singleton.setProhibitionsByOrganization(prohibitions);
    singleton.setStored(preferences, consent);
    return singleton;
  }
  singleton = createUsageDataPolicy({ preferences, consent, prohibitions });
  return singleton;
}

export function getUsageDataPolicy(): UsageDataPolicy {
  singleton ??= createUsageDataPolicy();
  return singleton;
}

export function getEffectiveUsageDataPolicy(): UsageDataPreferences {
  return getUsageDataPolicy().getEffectiveUsageDataPolicy();
}

export function denyStoredUsageData(denied: readonly UsageDataKey[]): void {
  const policy = getUsageDataPolicy();
  const { preferences, prohibitedBy, effective } =
    policy.getUsageDataPolicySnapshot();
  const unreadable =
    prohibitedBy.productAnalytics?.preferencesUnreadable === true;
  if (unreadable && denied.every((key) => !effective[key])) return;
  for (const key of denied) preferences[key] = false;
  policy.setPreferences(preferences);
}

export function withdrawStoredUsageDataConsent(): void {
  const policy = getUsageDataPolicy();
  if (policy.isConsentPending()) return;
  policy.setStored(policy.getUsageDataPolicySnapshot().preferences, {
    accepted: false,
    analyticsDeclinedAtOnboarding: policy.wasAnalyticsDeclinedAtOnboarding(),
  });
}
