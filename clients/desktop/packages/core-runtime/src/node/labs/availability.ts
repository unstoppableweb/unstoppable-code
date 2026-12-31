import {
  isLabsExperimentAvailability,
  parseLabsExperimentAvailability,
  type LabsExperimentAvailability,
  type LabsExperimentAvailabilitySource,
} from '@canopy/protocol/experiments';
import {
  CLIENT_FEATURE_FLAGS,
  type FeatureFlagDefaultMode,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';
import type { LabsRegistryEntry } from './types';

export interface LabsAvailabilityState {
  snapshot: FeatureFlagSnapshot;
  contextIdentity: string | null;
  liveValues: Readonly<Record<string, unknown>>;
}
export type LabsAvailabilityFallbackPolicy = (
  entry: LabsRegistryEntry,
  mode: FeatureFlagDefaultMode,
) => LabsExperimentAvailability | undefined;

export interface ResolvedLabsAvailability {
  availability: LabsExperimentAvailability;
  source: LabsExperimentAvailabilitySource;
}

export function resolveLabsAvailabilityWithSource(
  entry: LabsRegistryEntry,
  state: LabsAvailabilityState,
  cached: Readonly<Record<string, LabsExperimentAvailability>>,
  fallbackPolicy?: LabsAvailabilityFallbackPolicy,
): ResolvedLabsAvailability {
  if (entry.fixtureAvailability !== undefined)
    return { availability: entry.fixtureAvailability, source: 'fixture' };
  if (state.snapshot.status === 'not_configured')
    return resolveFallback(entry, 'launchdarkly_disabled', fallbackPolicy);
  const live = state.liveValues[entry.flagKey];
  if (isLabsExperimentAvailability(live))
    return { availability: live, source: 'live' };
  const cachedValue = cached[entry.flagKey];
  if (isLabsExperimentAvailability(cachedValue))
    return { availability: cachedValue, source: 'cache' };
  return resolveFallback(
    entry,
    'launchdarkly_enabled_unavailable',
    fallbackPolicy,
  );
}

function resolveFallback(
  entry: LabsRegistryEntry,
  mode: FeatureFlagDefaultMode,
  policy: LabsAvailabilityFallbackPolicy | undefined,
): ResolvedLabsAvailability {
  const flag = Object.values(CLIENT_FEATURE_FLAGS).find(
    (flag) => flag.key === entry.flagKey,
  );
  const registered = parseLabsExperimentAvailability(
    mode === 'launchdarkly_disabled'
      ? flag?.launchDarklyDisabledDefaultValue
      : flag?.launchDarklyEnabledUnavailableValue,
    mode === 'launchdarkly_disabled' ? 'on' : 'offered',
  );
  const policyValue = policy?.(entry, mode);
  return isLabsExperimentAvailability(policyValue)
    ? { availability: policyValue, source: 'policy_fallback' }
    : { availability: registered, source: 'registered_fallback' };
}
