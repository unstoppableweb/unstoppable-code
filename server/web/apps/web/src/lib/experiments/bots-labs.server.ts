import 'server-only';
import {
  BOTS_EXPERIMENT,
  ORCHESTRATOR_PAGE_EXPERIMENT,
} from '@canopy/protocol/experiments';
import {
  isAccountLabsExperimentEnabled,
  type AccountLabsUser,
} from '@/lib/experiments/account-labs';

/**
 * Whether the Portal shows Bots (CAN-8318): the account's Bots choice from
 * desktop Settings → Labs, with its Orchestrator page prerequisite, as
 * desktop requires. Web Labs never lists either. A failed read is off. The
 * paired computer still applies its own Bots experiment to what it lists.
 */
export async function isBotsLabsEnabledForUser(
  user: AccountLabsUser,
): Promise<boolean> {
  const [bots, orchestratorPage] = await Promise.all([
    isAccountLabsExperimentEnabled(user, BOTS_EXPERIMENT.id),
    isAccountLabsExperimentEnabled(user, ORCHESTRATOR_PAGE_EXPERIMENT.id),
  ]);
  return bots && orchestratorPage;
}
