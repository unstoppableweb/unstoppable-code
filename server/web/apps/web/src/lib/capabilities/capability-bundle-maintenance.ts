import { serializeCanonicalCapabilityBundle } from '@canopy/protocol/capability-bundle';
import { getActiveKeyVersion } from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import {
  CapabilityBundleStorageError,
  openCapabilityBundle,
  sealCapabilityBundle,
} from './sealed-capability-bundle';

/** Bounded operator pass; callers log counts only, never row contents. */
export async function rewrapSealedCapabilityBundles(options: {
  readonly afterId: number;
  readonly apply: boolean;
}): Promise<{
  readonly afterId: number;
  readonly scanned: number;
  readonly changed: number;
}> {
  const activeVersion = getActiveKeyVersion();
  const rows = await prisma.sealedCapabilityBundle.findMany({
    where: { id: { gt: options.afterId } },
    orderBy: { id: 'asc' },
    take: 25,
  });
  let changed = 0;
  for (const row of rows) {
    if (row.storageVersion !== 1) throw new CapabilityBundleStorageError();
    const identity = {
      ownerUserId: row.ownerUserId,
      chatExternalId: row.chatExternalId,
    };
    const bundle = openCapabilityBundle(
      { envelope: row.payloadEncrypted, keyVersion: row.keyVersion },
      row.digest,
      identity,
    );
    if (row.keyVersion === activeVersion) continue;
    const sealed = sealCapabilityBundle(
      serializeCanonicalCapabilityBundle(bundle),
      row.digest,
      identity,
    );
    if (sealed.keyVersion !== activeVersion)
      throw new CapabilityBundleStorageError();
    if (!options.apply) continue;
    const result = await prisma.sealedCapabilityBundle.updateMany({
      where: {
        id: row.id,
        payloadEncrypted: row.payloadEncrypted,
        keyVersion: row.keyVersion,
      },
      data: {
        payloadEncrypted: sealed.envelope,
        keyVersion: sealed.keyVersion,
      },
    });
    changed += result.count;
  }
  return {
    afterId: rows.at(-1)?.id ?? options.afterId,
    scanned: rows.length,
    changed,
  };
}
