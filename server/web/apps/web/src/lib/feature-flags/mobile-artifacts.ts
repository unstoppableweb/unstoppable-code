import 'server-only';
import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import type { BrowserFeatureFlagUser } from './context';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

export function isMobileArtifactsEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(
    SERVER_ONLY_FEATURE_FLAGS.mobileArtifactsEnabled,
    user,
    'mobile artifacts',
  );
}
