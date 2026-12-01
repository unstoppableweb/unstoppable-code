import type { Prisma } from '../../../../generated/client';
import { prisma } from '@/lib/prisma';
import { serviceAccountEmail } from '@/lib/admin/service-accounts-service';
import { hashWorkspaceTemplateDocument } from '../workspace-template-core';
import { templatePublicationSecretRefusal } from '../workspace-template-secret-refusal';
import { updateBlueprintCuration } from './blueprint-admin-service';
import { CURATED_BLUEPRINTS } from './curated-blueprints';
import { WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL } from '@canopy/protocol';

/**
 * The first-party owner of every curated Blueprint.
 *
 * Fixed rather than generated for the same reason the Blueprint ids are: the
 * seed runs in every environment and must converge on ONE owner, so a rerun
 * (or a second environment) reuses this row instead of minting a parallel
 * service account that leaves half the Blueprints owned by a stranger.
 *
 * `updateBlueprintCuration` refuses to curate a share whose owner is not a
 * service account, so this identity is load-bearing rather than cosmetic.
 */
export const CURATED_BLUEPRINT_OWNER_EXTERNAL_ID =
  'f2b1c6e4-9a0d-4f77-8f1e-3c5b7d2a6e90';
const CURATED_BLUEPRINT_OWNER_NAME = WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL;

export interface SeedCuratedBlueprintsResult {
  readonly ownerUserId: number;
  /** Blueprint names in seed order, for an operator-readable deploy log. */
  readonly seeded: readonly string[];
}

/**
 * Idempotent owner bootstrap.
 *
 * `update: {}` on purpose: the row is created once and then left alone, so an
 * admin who renames the account keeps that name across deploys. Only the
 * identity fields the curation guard reads are asserted, and only at create.
 */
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

/**
 * Upserts every curated Blueprint and marks it curated (CAN-2964).
 *
 * Safe to run on every deploy, which is the point: the documents live in
 * `curated-blueprints.ts`, so editing one there and shipping it updates the
 * live Blueprint. `externalId` is the upsert key, so ids are permanent and a
 * renamed id strands the old row as a second curated entry rather than
 * replacing it.
 *
 * Curation goes through `updateBlueprintCuration` rather than a `curated: true`
 * column write, so the service-account and document-validation guards apply to
 * the seed exactly as they do to the admin route. It is called in-process
 * instead of over HTTP: this function already writes the row through Prisma, so
 * an admin bearer token to flip a boolean it is trusted to set would buy
 * nothing and would put a production admin key in the deploy path.
 */
export async function seedCuratedBlueprints(): Promise<SeedCuratedBlueprintsResult> {
  // Every seed is checked before anything is written, so one whose inline
  // skill looks like it holds a secret fails the deploy with no public row.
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
        // Repointed, not just set on create, so an environment seeded under an
        // earlier owner converges here instead of keeping two first-party
        // accounts forever. Safe because these are canned first-party rows
        // rather than user content.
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
