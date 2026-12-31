import type { Prisma } from '../../../../generated/client';
import { prisma } from '@/lib/prisma';
import { serviceAccountEmail } from '@/lib/admin/service-accounts-service';
import { hashWorkspaceTemplateDocument } from '../workspace-template-core';
import { templatePublicationSecretRefusal } from '../workspace-template-secret-refusal';
import { updateBlueprintCuration } from './blueprint-admin-service';
import { CURATED_BLUEPRINTS } from './curated-blueprints';
import { WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL } from '@canopy/protocol';

export const CURATED_BLUEPRINT_OWNER_EXTERNAL_ID =
  'f2b1c6e4-9a0d-4f77-8f1e-3c5b7d2a6e90';
const CURATED_BLUEPRINT_OWNER_NAME = WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL;

export interface SeedCuratedBlueprintsResult {
  readonly ownerUserId: number;
  readonly seeded: readonly string[];
}

async function ensureOwnerUserId(): Promise<number> {
  const owner = await prisma.user.upsert({
    where: { externalId: CURATED_BLUEPRINT_OWNER_EXTERNAL_ID },
    update: {},
    create: {
      externalId: CURATED_BLUEPRINT_OWNER_EXTERNAL_ID,
      name: CURATED_BLUEPRINT_OWNER_NAME,
      email: serviceAccountEmail(CURATED_BLUEPRINT_OWNER_EXTERNAL_ID),
      role: 'VIEWER',
      status: 'ACTIVE',
      emailVerified: false,
      isServiceAccount: true,
    },
    select: { id: true },
  });
  return owner.id;
}

export async function seedCuratedBlueprints(): Promise<SeedCuratedBlueprintsResult> {
  for (const seed of CURATED_BLUEPRINTS) {
    const secretRefusal = templatePublicationSecretRefusal(seed.document);
    if (secretRefusal) throw secretRefusal;
  }
  const createdByUserId = await ensureOwnerUserId();
  const seeded: string[] = [];

  for (const seed of CURATED_BLUEPRINTS) {
    const pinnedContentHash = hashWorkspaceTemplateDocument(seed.document);
    const pinnedDocument: Prisma.InputJsonValue = JSON.parse(
      JSON.stringify(seed.document),
    );
    await prisma.workspaceTemplateShare.upsert({
      where: { externalId: seed.externalId },
      update: {
        pinnedDocument,
        pinnedContentHash,
        pinnedName: seed.document.name,
        pinnedDescription: seed.document.description,
        revokedAt: null,
        audience: 'PUBLIC',
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
        createdByUserId,
      },
      create: {
        externalId: seed.externalId,
        pinnedDocument,
        pinnedContentHash,
        pinnedName: seed.document.name,
        pinnedDescription: seed.document.description,
        createdByUserId,
        audience: 'PUBLIC',
      },
    });
    await updateBlueprintCuration(seed.externalId, true);
    seeded.push(seed.document.name);
  }

  return { ownerUserId: createdByUserId, seeded };
}
