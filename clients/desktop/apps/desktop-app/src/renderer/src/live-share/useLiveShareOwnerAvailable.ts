import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

/**
 * Whether this window may offer Share (CAN-10120, D27): the owner's
 * `canopy-live-share` is on and the window shows this computer, not a paired
 * one. Viewer surfaces never read this.
 */
export function useLiveShareOwnerAvailable(): boolean {
  const flag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyLiveShare.key),
  );
  const remote = useRemoteControlStore(
    (state) => state.context.mode === 'remote',
  );
  return flag && !remote;
}
