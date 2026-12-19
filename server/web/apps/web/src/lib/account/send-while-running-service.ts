import 'server-only';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  readStoredSendWhileRunning,
  type AccountSendWhileRunning,
  type AccountSendWhileRunningUpdate,
} from '@canopy/protocol/settings/account-send-while-running';
import { prisma } from '@/lib/prisma';

/**
 * Account → Appearance → "When a turn is running" (CAN-7352): the account's
 * Steer or Queue choice, for the session route
 * (`/api/account/appearance/send-while-running`). Desktop keeps its own
 * choice per computer; the two are not synced.
 */
const SELECT = { sendWhileRunning: true } as const;

/**
 * The saved choice. `steerByDefault` is always `true` (CAN-10532): the Labs
 * experiment it reported is retired, and older bundles require the field and
 * hide the row while it is false.
 */
export async function getAccountSendWhileRunning(user: {
  readonly id: number;
}): Promise<AccountSendWhileRunning> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: SELECT,
  });
  return {
    sendWhileRunning: readStoredSendWhileRunning(row?.sendWhileRunning),
    steerByDefault: true,
  };
}

/**
 * Saves the choice, touching no other column, and answers with what the
 * account now holds.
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
