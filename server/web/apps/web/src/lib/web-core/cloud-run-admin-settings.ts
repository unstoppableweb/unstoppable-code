import 'server-only';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

export const WEB_CORE_CLOUD_RUN_ACCOUNT_CAP = 5;

function ownerOfQueueKey(
  queueKey: string,
): { readonly ownerKind: string; readonly ownerId: string } | null {
  const split = queueKey.indexOf(':');
  if (split <= 0 || split === queueKey.length - 1) return null;
  return {
    ownerKind: queueKey.slice(0, split),
    ownerId: queueKey.slice(split + 1),
  };
}

export async function cloudRunAccountCap(
  queueKey: string,
  db: Pick<Prisma.TransactionClient, 'cloudRunAccountCapOverride'> = prisma,
): Promise<number> {
  const owner = ownerOfQueueKey(queueKey);
  if (owner === null) return WEB_CORE_CLOUD_RUN_ACCOUNT_CAP;
  const override = await db.cloudRunAccountCapOverride.findUnique({
    where: { ownerKind_ownerId: owner },
    select: { cap: true },
  });
  return override?.cap ?? WEB_CORE_CLOUD_RUN_ACCOUNT_CAP;
}

export async function cloudRunsStoppedForBrand(
  brandId: string,
): Promise<boolean> {
  const row = await prisma.cloudRunKillSwitch.findUnique({
    where: { brandId },
    select: { engaged: true },
  });
  return row?.engaged === true;
}
