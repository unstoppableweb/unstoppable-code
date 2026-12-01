// ---------------------------------------------------------------------------
// Administrator settings the cloud run service reads (CAN-6377, plan CP-44):
// each account's admitted-run cap, with an administrator's override, and
// each brand's kill switch. The admin API (`src/lib/admin/cloud-runs-service.ts`)
// writes them; the run service (`cloud-run-service.ts`) only reads them.
// ---------------------------------------------------------------------------

import 'server-only';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

/**
 * Admitted runs one account may hold: the desktop's default pipeline cap
 * (`maxActive.pipeline`), per person or organization instead of per app.
 * An administrator may override it per account.
 */
export const WEB_CORE_CLOUD_RUN_ACCOUNT_CAP = 5;

/**
 * The account an admission queue key names (`admissionQueueKeyOf`): its
 * owner kind, then its id, which may itself hold colons.
 */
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

/**
 * The admitted runs the account `queueKey` names may hold. Admission passes
 * its transaction, so the read uses the connection that holds the lock.
 */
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

/** Whether an administrator stopped new cloud runs for the brand. */
export async function cloudRunsStoppedForBrand(
  brandId: string,
): Promise<boolean> {
  const row = await prisma.cloudRunKillSwitch.findUnique({
    where: { brandId },
    select: { engaged: true },
  });
  return row?.engaged === true;
}
