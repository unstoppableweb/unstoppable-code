// The feature flag evaluator core-daemon runs (CAN-9905); Electron main
// mirrors its state read-only through `core.featureFlag.*`.
export {
  FEATURE_FLAG_TARGETING_REQUIRED_ERROR,
  FeatureFlagEvaluator,
  FeatureFlagTargetingStaleError,
  LAUNCHDARKLY_RETRY_DELAYS_MS,
  LAUNCHDARKLY_RETRY_TRIGGER_MIN_INTERVAL_MS,
  featureFlagContextIdentity,
  type FeatureFlagAppDiagnostic,
  type FeatureFlagEvaluatorOptions,
  type FeatureFlagLaunchDarklyClient,
  type FeatureFlagLaunchDarklyOptions,
  type FeatureFlagLaunchDarklyStart,
  type FeatureFlagRecoveryTrigger,
  type FeatureFlagRetryTrigger,
} from './service';
export {
  createDaemonFeatureFlagHandlers,
  type DaemonFeatureFlagHandlers,
} from './daemon-handlers';
