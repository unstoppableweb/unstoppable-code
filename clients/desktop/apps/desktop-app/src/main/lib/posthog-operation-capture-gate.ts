import { setDesktopPostHogCapturePolicy } from '@canopy/desktop-instrumentation/node';
import {
  CLIENT_FEATURE_FLAGS,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';
import { getUsageDataPolicy } from './usage-data-policy';

export interface PostHogCaptureFlagSource {
  getSnapshot: () => FeatureFlagSnapshot;
  onSnapshotChanged: (
    listener: (snapshot: FeatureFlagSnapshot) => void,
  ) => () => void;
}

export interface PostHogOperationCaptureState {
  readonly enabled: boolean;
  readonly errorsEnabled: boolean;
}

let captureState: PostHogOperationCaptureState | undefined;
const captureListeners = new Set<() => void>();

export function getPostHogOperationCaptureState():
  | PostHogOperationCaptureState
  | undefined {
  return captureState;
}

export function subscribePostHogOperationCaptureChanges(
  listener: () => void,
): () => void {
  captureListeners.add(listener);
  return (): void => {
    captureListeners.delete(listener);
  };
}

let captureFlagEnabled = false;

function applyCapturePolicy(): void {
  const usage = getUsageDataPolicy().getEffectiveUsageDataPolicy();
  const enabled = captureFlagEnabled && usage.productAnalytics;
  const errorsEnabled = captureFlagEnabled && usage.errorReports;
  setDesktopPostHogCapturePolicy({
    events: enabled,
    errors: errorsEnabled,
    launchEvents: usage.productAnalytics,
  });
  if (
    captureState?.enabled === enabled &&
    captureState.errorsEnabled === errorsEnabled
  )
    return;
  captureState = { enabled, errorsEnabled };
  for (const listener of Array.from(captureListeners)) {
    try {
      listener();
    } catch {}
  }
}

function applyCaptureFlag(snapshot: FeatureFlagSnapshot): void {
  captureFlagEnabled =
    snapshot.values[CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key] ===
    true;
  applyCapturePolicy();
}

export function installPostHogOperationCaptureGate(
  source: PostHogCaptureFlagSource,
): () => void {
  const unsubscribeFlags = source.onSnapshotChanged(applyCaptureFlag);
  const unsubscribePolicy = getUsageDataPolicy().subscribe(applyCapturePolicy);
  applyCaptureFlag(source.getSnapshot());
  return (): void => {
    unsubscribeFlags();
    unsubscribePolicy();
    captureFlagEnabled = false;
    applyCapturePolicy();
  };
}
