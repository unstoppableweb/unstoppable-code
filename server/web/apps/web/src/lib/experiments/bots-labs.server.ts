import 'server-only';
import { BOTS_EXPERIMENT } from '@canopy/protocol/experiments';
import {
  isAccountLabsExperimentEnabled,
  type AccountLabsUser,
} from '@/lib/experiments/account-labs';

/**
 * Whether the Portal shows Bots (CAN-8318): the account's Bots choice from
 * desktop Settings → Labs. Web Labs never lists it. A failed read is off. The
 * paired computer still applies its own Bots experiment to what it lists.
 */
export async function isBotsLabsEnabledForUser(
  user: AccountLabsUser,
): Promise<boolean> {
  return isAccountLabsExperimentEnabled(user, BOTS_EXPERIMENT.id);
}
