import {
  CLIENT_FEATURE_FLAGS,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';

export function webPreviewFlagOn(
  snapshot: Pick<FeatureFlagSnapshot, 'status' | 'values'>,
): boolean {
  return (
    snapshot.status === 'ready' &&
    snapshot.values[CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key] === true
  );
}
