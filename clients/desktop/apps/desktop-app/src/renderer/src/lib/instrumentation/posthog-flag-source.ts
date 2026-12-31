import type { UsageDataPolicySnapshot } from '@canopy/desktop-shared/types';
import type { PostHogRuntimeFlags } from '@canopy/desktop-instrumentation/types';
import {
  CLIENT_FEATURE_FLAGS,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';

function postHogFlagsFromSnapshot(snapshot: FeatureFlagSnapshot): {
  captureEnabled: boolean;
  sessionReplaySampleRate: number;
  autocaptureEnabled: boolean;
} {
  return {
    captureEnabled:
      snapshot.values[CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key],
    sessionReplaySampleRate:
      snapshot.values[
        CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key
      ],
    autocaptureEnabled:
      snapshot.values[CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key],
  };
}

export function createPostHogFlagSource(): {
  getSnapshot: () => Promise<PostHogRuntimeFlags>;
  onSnapshotChanged: (
    listener: (flags: PostHogRuntimeFlags) => void,
  ) => () => void;
} {
  let flags: FeatureFlagSnapshot | undefined;
  let policy: UsageDataPolicySnapshot | undefined;
  let flagsRevision = 0;
  let policyRevision = 0;
  const listeners = new Set<(flags: PostHogRuntimeFlags) => void>();
  const combine = (): PostHogRuntimeFlags => ({
    ...(flags
      ? postHogFlagsFromSnapshot(flags)
      : {
          captureEnabled: false,
          sessionReplaySampleRate: 0,
          autocaptureEnabled: false,
        }),
    productAnalytics: policy?.effective.productAnalytics === true,
    errorReports: policy?.effective.errorReports === true,
    sessionReplay: policy?.effective.sessionReplay === true,
  });
  return {
    getSnapshot: async () => {
      const startFlags = flagsRevision;
      const startPolicy = policyRevision;
      const [flagsRead, policyRead] = await Promise.allSettled([
        window.api.featureFlags.getSnapshot(),
        window.api.observability.getUsageDataPolicy(),
      ]);
      if (flagsRead.status === 'rejected') throw flagsRead.reason;
      const nextFlags = flagsRead.value;
      const nextPolicy =
        policyRead.status === 'fulfilled' ? policyRead.value : undefined;
      const pushed =
        flagsRevision !== startFlags || policyRevision !== startPolicy;
      if (flagsRevision === startFlags) flags = nextFlags;
      if (policyRevision === startPolicy && nextPolicy) policy = nextPolicy;
      const combined = combine();
      if (pushed) listeners.forEach((listener) => listener(combined));
      return combined;
    },
    onSnapshotChanged: (listener) => {
      listeners.add(listener);
      const unsubscribeFlags = window.api.featureFlags.onSnapshotChanged(
        (snapshot) => {
          flagsRevision++;
          flags = snapshot;
          listener(combine());
        },
      );
      const unsubscribePolicy =
        window.api.observability.onUsageDataPolicyChanged((snapshot) => {
          policyRevision++;
          policy = snapshot;
          listener(combine());
        });
      return (): void => {
        listeners.delete(listener);
        unsubscribeFlags();
        unsubscribePolicy();
      };
    },
  };
}
