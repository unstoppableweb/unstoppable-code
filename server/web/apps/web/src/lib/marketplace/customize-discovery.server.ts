import 'server-only';
import { CUSTOMIZE_DISCOVERY_EXPERIMENT } from '@canopy/protocol/experiments';
import { isAccountLabsExperimentEnabled } from '@/lib/experiments/account-labs';
import { firstScreenUser } from '@/lib/first-screen/first-screen-read.server';

/**
 * Whether New Customize (CAN-6809) is on for this request's account. Portal
 * follows the account's `customize-discovery` choice from desktop Settings →
 * Labs; web Labs never lists it. Guests and unresolved accounts keep today's
 * Customize. The session user read is cached per request, so the plugins
 * layout and page share it.
 */
export async function isCustomizeDiscoveryEnabledForRequest(
  principalKind: 'guest' | 'account',
): Promise<boolean> {
  if (principalKind === 'guest') return false;
  const user = await firstScreenUser();
  if (user === null) return false;
  return isAccountLabsExperimentEnabled(
    user,
    CUSTOMIZE_DISCOVERY_EXPERIMENT.id,
  );
}
