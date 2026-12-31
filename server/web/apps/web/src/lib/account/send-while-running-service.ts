import 'server-only';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  readStoredSendWhileRunning,
  type AccountSendWhileRunning,
  type AccountSendWhileRunningUpdate,
} from '@canopy/protocol/settings/account-send-while-running';
import { prisma } from '@/lib/prisma';

const SELECT = { sendWhileRunning: true } as const;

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
