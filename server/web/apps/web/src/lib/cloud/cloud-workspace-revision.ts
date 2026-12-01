import type { Prisma } from '../../../generated/client';

/**
 * Spread into the `data` of every write that changes a project field the web
 * core reads publish (name, color, lifecycle), so `revision` is the one
 * aggregate revision `core.workspace.*` checks (CAN-4158).
 */
export const CLOUD_WORKSPACE_REVISION_BUMP = {
  revision: { increment: 1 },
} as const satisfies Prisma.CloudWorkspaceUpdateManyMutationInput;
