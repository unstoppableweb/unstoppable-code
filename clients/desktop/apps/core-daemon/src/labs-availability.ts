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
import type { LabsExperiment } from '@canopy/desktop-shared/lib/labs-experiments';

/**
 * The flag state Labs availability reads, mirrored from core-daemon's
 * evaluator (CAN-9905): `contextIdentity` is the daemon's hash of every
 * targeting attribute.
 */
export interface LabsAvailabilityState {
  snapshot: FeatureFlagSnapshot;
  contextIdentity: string | null;
  liveValues: Readonly<Record<string, unknown>>;
}
/** Pure per-experiment override; undefined retains the registered flag default. */
export type LabsAvailabilityFallbackPolicy = (
  entry: LabsExperiment,
  mode: FeatureFlagDefaultMode,
) => LabsExperimentAvailability | undefined;

export interface ResolvedLabsAvailability {
  availability: LabsExperimentAvailability;
  source: LabsExperimentAvailabilitySource;
}
export function resolveLabsAvailability(
  entry: LabsExperiment,
  state: LabsAvailabilityState,
  cached: Readonly<Record<string, LabsExperimentAvailability>>,
  fallbackPolicy?: LabsAvailabilityFallbackPolicy,
): LabsExperimentAvailability {
  return resolveLabsAvailabilityWithSource(entry, state, cached, fallbackPolicy)
    .availability;
}

export function resolveLabsAvailabilityWithSource(
  entry: LabsExperiment,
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
  entry: LabsExperiment,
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
