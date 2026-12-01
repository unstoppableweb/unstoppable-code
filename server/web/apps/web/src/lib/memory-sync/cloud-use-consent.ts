import type { CloudMemoryConsent } from '@canopy/protocol/canopy-core';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMemorySyncEnabledForUserId } from '@/lib/feature-flags/memory-sync';
import { serverOnlyVariation } from '@/lib/feature-flags/server';
import { SERVER_ONLY_FEATURE_FLAGS } from '@/lib/feature-flags/server-only';
import { refuse } from '@/lib/web-core/operations';

/** Fail closed for missing, guest, inactive accounts and flag service failures. */
export async function cloudMemoryUseEnabled(userId: number): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user === null || user.isAnonymous || user.status !== 'ACTIVE')
      return false;
    if (!(await isMemorySyncEnabledForUserId(userId))) return false;
    return await serverOnlyVariation(
      SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch {
    return false;
  }
}

export async function readCloudMemoryConsent(
  userId: number,
  tx: Prisma.TransactionClient = prisma,
): Promise<CloudMemoryConsent> {
  const row = await tx.memorySyncSettings.findUnique({
    where: { userId },
    select: { revision: true, cloudAgentUseAllowed: true },
  });
  return {
    revision: row?.revision ?? 1,
    allowed: row?.cloudAgentUseAllowed === true,
  };
}

/** Shares the sync settings CAS revision, never its existing consents. */
export async function setCloudMemoryConsent(
  tx: Prisma.TransactionClient,
  userId: number,
  expectedRevision: number,
  allowed: boolean,
): Promise<CloudMemoryConsent> {
  await tx.memorySyncSettings.createMany({
    data: { userId },
    skipDuplicates: true,
  });
  const changed = await tx.memorySyncSettings.updateMany({
    where: { userId, revision: expectedRevision },
    data: { cloudAgentUseAllowed: allowed, revision: { increment: 1 } },
  });
  if (changed.count !== 1)
    throw refuse('conflict', 'Memory consent has changed.', {
      code: 'core.memory.consent.revisionConflict',
    });
  return { revision: expectedRevision + 1, allowed };
}
