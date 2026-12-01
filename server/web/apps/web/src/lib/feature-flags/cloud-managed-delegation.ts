import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import type { BrowserFeatureFlagUser } from './context';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudManagedDelegation;

/**
 * Rollout gate for cloud managed delegation (CAN-6291), evaluated for the
 * signed-in user a web core session acts for. The web core reports its
 * `core.managedDelegation.*` operations available only while it is on. Only
 * a served `true` opens it; an unconfigured provider, an unavailable one and
 * a context that cannot be built are all off.
 */
export function isCloudManagedDelegationEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(FLAG, user, 'cloud managed delegation');
}
