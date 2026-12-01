import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildApiUserFeatureFlagContext } from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudAgentSettings;

export const CLOUD_AGENT_SETTINGS_FLAG_KEY = FLAG.key;

/**
 * Rollout gate for the account settings actions of cloud chat agents
 * (CAN-6315), evaluated for the chat owner a session credential names. Off
 * in both LaunchDarkly modes, so only a served `true` offers the actions; a
 * failed evaluation is off.
 */
export async function isCloudAgentSettingsEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  try {
    return await serverOnlyVariation(
      FLAG.key,
      buildApiUserFeatureFlagContext(user),
    );
  } catch {
    return false;
  }
}
