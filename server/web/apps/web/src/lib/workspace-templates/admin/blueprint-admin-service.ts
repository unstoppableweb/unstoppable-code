import {
  validateSharedWorkspaceTemplateDocument,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
} from '@canopy/protocol';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { WorkspaceTemplateServiceError } from '../workspace-template-core';
import { templatePublicationSecretRefusal } from '../workspace-template-secret-refusal';

export async function updateBlueprintCuration(
  externalId: string,
  curated: boolean,
): Promise<{ externalId: string; curated: boolean }> {
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(
      400,
      `Invalid ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} share id.`,
    );
  }
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: { externalId, revokedAt: null, audience: 'PUBLIC' },
    select: {
      id: true,
      pinnedDocument: true,
      createdByUser: { select: { isServiceAccount: true } },
    },
  });
  if (!share) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  const validation = validateSharedWorkspaceTemplateDocument(
    share.pinnedDocument,
  );
  if (!validation.ok) {
    throw new WorkspaceTemplateServiceError(400, validation.error);
  }
  if (curated) {
    const secretRefusal = templatePublicationSecretRefusal(validation.document);
    if (secretRefusal) throw secretRefusal;
  }
  if (curated && !share.createdByUser.isServiceAccount) {
    throw new WorkspaceTemplateServiceError(
      409,
      'Only a first-party service-account share can be curated.',
    );
  }
  const updated = await prisma.workspaceTemplateShare.updateMany({
    where: { id: share.id, revokedAt: null },
    data: {
      curated,
      ...(curated
        ? {
            audience: 'PUBLIC' as const,
            ownerOrganizationTeamId: null,
            ownerOrganizationId: null,
          }
        : {}),
    },
  });
  if (updated.count !== 1) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  return { externalId, curated };
}
