import type { Prisma } from '../../../generated/client';

export const CLOUD_WORKSPACE_REVISION_BUMP = {
  revision: { increment: 1 },
} as const satisfies Prisma.CloudWorkspaceUpdateManyMutationInput;
