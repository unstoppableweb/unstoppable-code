import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildApiUserFeatureFlagContext } from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudAgentFeed;

export const CLOUD_AGENT_FEED_FLAG_KEY = FLAG.key;

export async function isCloudAgentFeedEnabledForApiUser(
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
