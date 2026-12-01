import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import type { BrowserFeatureFlagUser } from './context';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudPipelines;

/**
 * Rollout gate for cloud pipeline runs (CAN-6085), evaluated for the owner of
 * the runs: the signed-in user a web core session acts for. The web core
 * serves its cloud pipeline run operations only while it is on. Only a served
 * `true` opens it; an unconfigured provider, an unavailable one and a context
 * that cannot be built are all off.
 */
export function isCloudPipelinesEnabledFor(
  owner: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(FLAG, owner, 'cloud pipelines');
}
