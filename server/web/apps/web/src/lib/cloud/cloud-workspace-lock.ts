import type { Prisma } from '../../../generated/client';

export async function lockCloudWorkspace(
  tx: Prisma.TransactionClient,
  workspaceId: number,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM cloud_workspaces WHERE id = ${workspaceId} FOR UPDATE`;
}
