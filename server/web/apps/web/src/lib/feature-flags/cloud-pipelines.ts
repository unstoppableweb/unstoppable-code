import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import type { BrowserFeatureFlagUser } from './context';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudPipelines;

export function isCloudPipelinesEnabledFor(
  owner: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(FLAG, owner, 'cloud pipelines');
}
