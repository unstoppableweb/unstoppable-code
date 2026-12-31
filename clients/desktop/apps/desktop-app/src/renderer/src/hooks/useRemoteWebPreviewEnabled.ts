import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';

export function useRemoteWebPreviewEnabled(): boolean {
  return useFeatureFlagsStore(
    (s) =>
      s.snapshot.status === 'ready' &&
      s.snapshot.values[CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key] ===
        true,
  );
}
