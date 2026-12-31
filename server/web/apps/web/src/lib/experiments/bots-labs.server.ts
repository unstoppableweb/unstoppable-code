import 'server-only';
import { BOTS_EXPERIMENT } from '@canopy/protocol/experiments';
import {
  isAccountLabsExperimentEnabled,
  type AccountLabsUser,
} from '@/lib/experiments/account-labs';

export async function isBotsLabsEnabledForUser(
  user: AccountLabsUser,
): Promise<boolean> {
  return isAccountLabsExperimentEnabled(user, BOTS_EXPERIMENT.id);
}
