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

/*
 * What main's host consumers of preferences may act on under a daemon-owned
 * preferences row (CAN-8593): the usage-data policy, the Skill safety check's
 * consent, the suggestions gate and the one-window switch. The outbox around
 * the daemon client is the only source; it announces every change. The
 * in-process port registers no source, so its commits apply as before.
 *
 * The rule: privacy effects follow only values the daemon acknowledged. A
 * flow or consent turns on only when every acknowledged value has it on; a
 * queued restriction (a revocation, a consent withdrawal) applies at once in
 * every phase. What is served, the queue included, answers reads and drives
 * only the one-window switch.
 */

export type HostAuthorityValues = Pick<
  PreferencesData,
  | 'usageData'
  | 'legalConsentAcceptedAt'
  | 'usageAnalyticsDeclinedAtOnboarding'
  | 'oneWindowEnabled'
  | 'suggestions'
  | 'skillSuggestionsEnabled'
>;

/** Restrictions a queued save holds: in force until the daemon has them. */
export interface HostPendingRestrictions {
  readonly revokedFlows: readonly string[];
  readonly consentWithdrawn: boolean;
  readonly declinedAtOnboarding: boolean;
}

export interface HostAuthority<T = HostAuthorityValues> {
  /**
   * `unconfirmed` while preferences are unproven (a held or last-good
   * restore, an unreadable or unproven disk copy): nothing turns on.
   */
  readonly kind: 'confirmed' | 'unconfirmed';
  /** What reads are served: the stored values with the queue over them. */
  readonly served: T;
  /**
   * The values the daemon has acknowledged: the client's cached document
   * and, while the daemon is unreachable, the disk copy it last wrote.
   */
  readonly acknowledged: readonly T[];
  readonly pending: HostPendingRestrictions;
}

/** The usage-data state a confirmed authority allows, in one recompute. */
export interface HostUsageDataTarget {
  readonly usageData: UsageDataPreferences;
  readonly consent: UsageDataConsentState;
}

/** What an unconfirmed authority turns off; it never turns anything on. */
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

/** The latest registered source answers; returns its unregister. */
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

/** Null with no source, or before the source has read anything. */
export function readHostAuthority(): HostAuthority | null {
  return sources.length === 0 ? null : sources[sources.length - 1]();
}

/**
 * Whether the source, not a commit, decides what main's usage-data policy
 * and suggestions gate hold: true under a daemon-owned preferences row.
 */
export function ownsHostUsageData(): boolean {
  return sources.length > 0;
}

/** Calls `listener` after each change the source announces. */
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

/** A confirmed authority's target: acknowledged values, restrictions over them. */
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

/**
 * Every flow off in an acknowledged value or revoked in the queue, and a
 * queued consent withdrawal. Consent missing from a provisional value is no
 * withdrawal: a held restore may lack it.
 */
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

/**
 * The suggestions gate a confirmed authority sets, or null to leave it as it
 * is: unconfirmed, or acknowledged values that disagree. Either direction can
 * purge skill history or start fingerprinting, so only a value every
 * acknowledged copy holds may set it.
 */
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
