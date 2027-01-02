import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

export function useLiveShareOwnerAvailable(): boolean {
  const flag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyLiveShare.key),
  );
  const remote = useRemoteControlStore(
    (state) => state.context.mode === 'remote',
  );
  return flag && !remote;
}
