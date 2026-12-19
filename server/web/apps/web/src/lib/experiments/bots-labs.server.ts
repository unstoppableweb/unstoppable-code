import 'server-only';
import { BOTS_EXPERIMENT } from '@canopy/protocol/experiments';
import {
  isAccountLabsExperimentEnabled,
  type AccountLabsUser,
} from '@/lib/experiments/account-labs';

/**
 * Whether the Portal shows Bots (CAN-8318): the `canopy-desktop-labs-bots`
 * flag for this account alone (CAN-10543, `isBotsAvailable`). A failed read
 * is off. The paired computer still applies its own gate to what it lists.
 */
export async function isBotsLabsEnabledForUser(
  user: AccountLabsUser,
): Promise<boolean> {
  return isAccountLabsExperimentEnabled(user, BOTS_EXPERIMENT.id);
}
