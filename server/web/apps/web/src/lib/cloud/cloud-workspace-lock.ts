import type { Prisma } from '../../../generated/client';

/**
 * Every lifecycle/membership/provisioning finalization uses this same lock.
 * Its own module so the worktree store and the lifecycle service, which both
 * take it, do not import each other (REG-3022 C1); the lifecycle service
 * re-exports it for every existing caller.
 */
export async function lockCloudWorkspace(
  tx: Prisma.TransactionClient,
  workspaceId: number,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM cloud_workspaces WHERE id = ${workspaceId} FOR UPDATE`;
}
