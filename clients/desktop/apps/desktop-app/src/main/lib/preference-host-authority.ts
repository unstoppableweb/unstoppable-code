import {
  USAGE_DATA_KEYS,
  type PreferencesData,
  type UsageDataKey,
  type UsageDataPreferences,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from './main-process-logging';
import {
  usageDataConsentStateOf,
  type UsageDataConsentState,
} from './usage-data-policy';

export type HostAuthorityValues = Pick<
  PreferencesData,
  | 'usageData'
  | 'legalConsentAcceptedAt'
  | 'usageAnalyticsDeclinedAtOnboarding'
  | 'oneWindowEnabled'
  | 'suggestions'
  | 'skillSuggestionsEnabled'
>;

export interface HostPendingRestrictions {
  readonly revokedFlows: readonly string[];
  readonly consentWithdrawn: boolean;
  readonly declinedAtOnboarding: boolean;
}

export interface HostAuthority<T = HostAuthorityValues> {
  readonly kind: 'confirmed' | 'unconfirmed';
  readonly served: T;
  readonly acknowledged: readonly T[];
  readonly pending: HostPendingRestrictions;
}

export interface HostUsageDataTarget {
  readonly usageData: UsageDataPreferences;
  readonly consent: UsageDataConsentState;
}

export interface HostUsageDataRestrictions {
  readonly revokedFlows: readonly UsageDataKey[];
  readonly consentWithdrawn: boolean;
}

export type HostSuggestionsGate = Pick<
  HostAuthorityValues,
  'suggestions' | 'skillSuggestionsEnabled'
>;

type Source = () => HostAuthority | null;

const sources: Source[] = [];
const listeners = new Set<() => void>();

export function registerHostAuthoritySource(read: Source): () => void {
  sources.push(read);
  notifyHostAuthorityChanged();
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    const index = sources.lastIndexOf(read);
    if (index !== -1) sources.splice(index, 1);
    notifyHostAuthorityChanged();
  };
}

export function readHostAuthority(): HostAuthority | null {
  return sources.length === 0 ? null : sources[sources.length - 1]();
}

export function ownsHostUsageData(): boolean {
  return sources.length > 0;
}

export function subscribeHostAuthority(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyHostAuthorityChanged(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[preferences] host authority listener failed', error);
    }
  }
}

export function usageDataTargetOf(
  authority: HostAuthority,
): HostUsageDataTarget {
  const { acknowledged, pending } = authority;
  const known = acknowledged.length > 0;
  const usageData: UsageDataPreferences = { ...authority.served.usageData };
  for (const key of USAGE_DATA_KEYS)
    usageData[key] =
      known &&
      !pending.revokedFlows.includes(key) &&
      acknowledged.every((value) => value.usageData[key]);
  const consents = acknowledged.map(usageDataConsentStateOf);
  return {
    usageData,
    consent: {
      accepted:
        known &&
        !pending.consentWithdrawn &&
        consents.every((consent) => consent.accepted),
      analyticsDeclinedAtOnboarding:
        pending.declinedAtOnboarding ||
        consents.some((consent) => consent.analyticsDeclinedAtOnboarding),
    },
  };
}

export function restrictionsOf(
  authority: HostAuthority,
): HostUsageDataRestrictions {
  const { acknowledged, pending } = authority;
  return {
    revokedFlows: USAGE_DATA_KEYS.filter(
      (key) =>
        pending.revokedFlows.includes(key) ||
        acknowledged.some((value) => !value.usageData[key]),
    ),
    consentWithdrawn: pending.consentWithdrawn,
  };
}

const sameGate = (a: HostSuggestionsGate, b: HostSuggestionsGate): boolean =>
  JSON.stringify(a.suggestions) === JSON.stringify(b.suggestions) &&
  (a.skillSuggestionsEnabled !== false) ===
    (b.skillSuggestionsEnabled !== false);

export function suggestionsGateOf(
  authority: HostAuthority,
): HostSuggestionsGate | null {
  if (authority.kind !== 'confirmed') return null;
  const [first, ...rest] = authority.acknowledged;
  if (first === undefined || !rest.every((value) => sameGate(value, first)))
    return null;
  return {
    suggestions: first.suggestions,
    skillSuggestionsEnabled: first.skillSuggestionsEnabled,
  };
}
