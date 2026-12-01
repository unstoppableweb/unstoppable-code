import type { Prisma } from '../../../generated/client';

/**
 * A cleared cloud chats gateway key row. Rows are cleared rather than deleted
 * so the revision keeps advancing, and a key save that started before the
 * clear can never store its key (see `saveCloudGatewayKey`).
 *
 * Kept apart from `cloud-key.ts`, which imports `service.ts`, so the gateway
 * update services can clear keys in their own transaction without a cycle.
 */
export const CLEARED_CLOUD_GATEWAY_KEY_FIELDS = {
  apiKeyEnc: null,
  keyVersion: null,
  baseUrl: null,
  lastRejectedAt: null,
} as const;

/**
 * Clear the cloud chats keys stored for an organization's gateway, for every
 * member or only `userId`, inside the caller's transaction. Used when the
 * gateway is removed, so a key saved for it cannot come back if the same URL
 * is added again. Members without a row need none.
 */
export async function clearCloudGatewayKeyRows(
  tx: Prisma.TransactionClient,
  organizationId: number,
  userId?: number,
): Promise<void> {
  await tx.cloudAiGatewayKey.updateMany({
    where: { organizationId, ...(userId === undefined ? {} : { userId }) },
    data: { ...CLEARED_CLOUD_GATEWAY_KEY_FIELDS, revision: { increment: 1 } },
  });
}
