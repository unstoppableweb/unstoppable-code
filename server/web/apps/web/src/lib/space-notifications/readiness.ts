import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { variation } from '@/lib/feature-flags/server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedSpaceNotificationSettings;

export interface SpaceNotificationFlagUser {
  externalId: string;
  email: string;
  organizationExternalIds: readonly string[];
  personalOrganizationExternalId?: string | null;
  organizationTeamExternalIds: readonly string[];
}

/** The switch governs control visibility and preference writes only. Reads
 * and delivery enforcement never consult it, so turning it off keeps every
 * saved choice in force. */
export async function spaceNotificationWritesEnabled(
  user: SpaceNotificationFlagUser,
): Promise<boolean> {
  return variation(
    FLAG.key,
    await buildBrowserUserFeatureFlagContext({
      externalId: user.externalId,
      email: user.email,
      organizationExternalIds: user.organizationExternalIds,
      personalOrganizationExternalId: user.personalOrganizationExternalId,
      organizationTeamExternalIds: user.organizationTeamExternalIds,
    }),
  );
}
