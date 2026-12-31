import type { Prisma } from '../../../generated/client';

export const CLEARED_CLOUD_GATEWAY_KEY_FIELDS = {
  apiKeyEnc: null,
  keyVersion: null,
  baseUrl: null,
  lastRejectedAt: null,
} as const;

export async function clearCloudGatewayKeyRows(
  tx: Prisma.TransactionClient,
  organizationId: number,
  gatewayIds: readonly string[],
): Promise<void> {
  if (gatewayIds.length === 0) return;
  await tx.cloudAiGatewayKey.updateMany({
    where: { organizationId, gatewayId: { in: [...gatewayIds] } },
    data: { ...CLEARED_CLOUD_GATEWAY_KEY_FIELDS, revision: { increment: 1 } },
  });
}
