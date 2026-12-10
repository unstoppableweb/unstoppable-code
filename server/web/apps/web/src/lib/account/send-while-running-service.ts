import 'server-only';
import { STEER_BY_DEFAULT_EXPERIMENT } from '@canopy/protocol/experiments';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  readStoredSendWhileRunning,
  type AccountSendWhileRunning,
  type AccountSendWhileRunningUpdate,
} from '@canopy/protocol/settings/account-send-while-running';
import {
  isAccountLabsExperimentEnabled,
  type AccountLabsUser,
} from '@/lib/experiments/account-labs';
import { prisma } from '@/lib/prisma';

/**
 * Account → Appearance → "When a turn is running" (CAN-7352): the account's
 * Steer or Queue choice, for the session route
 * (`/api/account/appearance/send-while-running`). Desktop keeps its own
 * choice per computer; the two are not synced.
 */
const SELECT = { sendWhileRunning: true } as const;

/**
 * The saved choice and whether Labs "Steer by default" is on for the account,
 * which decides whether the row shows (a failed Labs read is off).
 */
export async function getAccountSendWhileRunning(
  user: AccountLabsUser,
): Promise<AccountSendWhileRunning> {
  const [row, steerByDefault] = await Promise.all([
    prisma.user.findUnique({ where: { id: user.id }, select: SELECT }),
    isAccountLabsExperimentEnabled(user, STEER_BY_DEFAULT_EXPERIMENT.id),
  ]);
  return {
    sendWhileRunning: readStoredSendWhileRunning(row?.sendWhileRunning),
    steerByDefault,
  };
}

/**
 * Saves the choice, touching no other column, and answers with what the
 * account now holds. Not gated on Labs: a choice saved while the experiment
 * is off changes nothing until something reads it.
 */
export async function updateAccountSendWhileRunning(
  user: { readonly id: number },
  sendWhileRunning: SendWhileRunning,
): Promise<AccountSendWhileRunningUpdate> {
  const row = await prisma.user.update({
    where: { id: user.id },
    data: { sendWhileRunning },
    select: SELECT,
  });
  const stored = readStoredSendWhileRunning(row.sendWhileRunning);
  if (stored === null) throw new Error('Saved choice did not read back');
  return { sendWhileRunning: stored };
}
