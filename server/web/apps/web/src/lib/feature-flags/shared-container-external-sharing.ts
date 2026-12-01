import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildApiUserFeatureFlagContext } from './context';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedContainerExternalSharing;

/** Server-authoritative gate for direct shared-container grants and invites. */
export async function isSharedContainerExternalSharingEnabled(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return variation(FLAG.key, buildApiUserFeatureFlagContext(user));
}
