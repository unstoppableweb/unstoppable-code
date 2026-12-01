import { DEFAULT_COWORK_WORKSPACE_NAME } from '@canopy/protocol/ui-labels';
import type { EnsureOrgDefaultChatsResponse } from '@canopy/protocol/org-projects';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { createOrgCoworkDefinition } from './org-cowork-definition';
import { runSerializableWrite } from './serializable';
import {
  loadOrgProjectSummary,
  requireOrganizationMembership,
} from './tracked-workspace-service';

function findDefaultChats(
  client: Prisma.TransactionClient,
  organizationId: number,
): Promise<{ id: number } | null> {
  return client.trackedWorkspace.findFirst({
    where: {
      ownerOrganizationId: organizationId,
      purpose: 'DEFAULT_CHATS',
      state: { not: 'DELETED' },
    },
    select: { id: true },
  });
}

export async function ensureOrganizationDefaultChats(
  actor: { id: number },
  organizationExternalId: string,
): Promise<EnsureOrgDefaultChatsResponse> {
  // Desktops call this on every listing and the row almost always exists, so
  // answer that case with plain reads; only creation needs SERIALIZABLE.
  const member = await requireOrganizationMembership(
    actor,
    organizationExternalId,
  );
  const found = await findDefaultChats(prisma, member.organizationId);
  if (found) {
    return loadOrgProjectSummary(
      prisma,
      found.id,
      actor.id,
      member.role === 'OWNER' || member.role === 'ADMIN',
      member.role === 'OWNER',
    );
  }
  return runSerializableWrite(
    async (tx) => {
      const membership = await requireOrganizationMembership(
        actor,
        organizationExternalId,
        tx,
      );
      const existing = await findDefaultChats(tx, membership.organizationId);
      const definition =
        existing ??
        (await createOrgCoworkDefinition(tx, {
          organizationId: membership.organizationId,
          name: DEFAULT_COWORK_WORKSPACE_NAME,
          purpose: 'default-chats',
          createdByUserId: actor.id,
          source: 'SEEDED',
          visibility: 'ORGANIZATION',
        }));
      return loadOrgProjectSummary(
        tx,
        definition.id,
        actor.id,
        membership.role === 'OWNER' || membership.role === 'ADMIN',
        membership.role === 'OWNER',
      );
    },
    'Another default Chats project is being created',
    { uniqueViolationRetries: 1 },
  );
}
