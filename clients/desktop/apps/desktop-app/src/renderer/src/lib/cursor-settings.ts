import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { useFeatureFlagsStore } from '@/stores/featureFlagsStore';

type FlagReader = Pick<
  ReturnType<typeof useFeatureFlagsStore.getState>,
  'isEnabled'
>;

export function isCursorHarnessReleased(state: FlagReader): boolean {
  return (
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCursorHarness.key) &&
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCursorHarnessReleased.key)
  );
}
