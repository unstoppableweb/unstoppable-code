import { orgProjectNameIdentity } from '@canopy/protocol/org-projects';
import type { Prisma } from '../../../generated/client';
import { TrackedWorkspaceServiceError } from './errors';

/** Must run under SERIALIZABLE, including other creation and rename writers. */
export async function assertOrganizationProjectNameAvailable(
  tx: Prisma.TransactionClient,
  organizationId: number,
  name: string,
  excludeId?: number,
  sharedCombinationsOnly = false,
): Promise<void> {
  const projects = await tx.trackedWorkspace.findMany({
    where: {
      ownerOrganizationId: organizationId,
      state: { not: 'DELETED' },
      purpose: 'PROJECT',
      ...(sharedCombinationsOnly
        ? {
            topology: 'MULTI_REPO' as const,
            visibility: 'ORGANIZATION' as const,
            source: 'MANUAL' as const,
          }
        : {}),
      ...(excludeId === undefined ? {} : { id: { not: excludeId } }),
    },
    select: { name: true },
  });
  if (
    projects.some(
      (project) =>
        orgProjectNameIdentity(project.name) === orgProjectNameIdentity(name),
    )
  ) {
    throw new TrackedWorkspaceServiceError(
      409,
      'A project with this name already exists',
      'name_conflict',
    );
  }
}

/** Private creation keeps its naming policy except for reserved shared names. */
export function assertNoSharedMultiRepoNameCollision(
  tx: Prisma.TransactionClient,
  organizationId: number,
  name: string,
): Promise<void> {
  return assertOrganizationProjectNameAvailable(
    tx,
    organizationId,
    name,
    undefined,
    true,
  );
}
