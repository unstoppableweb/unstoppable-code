import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../../generated/client';
import {
  validatePipelinePackageManifest,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import {
  ADMIN_AUTOMATION_CATALOG_SELECT,
  toAdminAutomationCatalogSummary,
} from '../catalog-service';
import {
  CuratedAutomationValidationError,
  validateCuratedAutomation,
  type ValidatedCuratedAutomation,
} from '../validate-curated-automation';
import type { CreateAutomationBody, UpdateAutomationBody } from './schemas';
import { readAutomationKey } from './schemas';
import { AutomationCatalogError } from './errors';
import {
  CURATED_PACKAGE_WORKFLOW_TRIGGER_MESSAGE,
  packageDeclaresWorkflowTrigger,
} from '@/lib/pipelines/package-child-triggers';
import { isRetiredChatFormAutomation } from '@/lib/automations/chat-form-guard';

const logger = loggerFor('curated-automation-admin');

function inputJson(value: unknown): Prisma.InputJsonValue {
  const normalized: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return normalized;
}

async function resolveOwnedPackage(
  tx: Prisma.TransactionClient,
  digest: string,
  adminId: number,
) {
  const packageRow = await tx.pipelinePackage.findFirst({
    where: {
      digest,
      automationLinks: {
        some: { automation: { createdByUserId: adminId } },
      },
    },
    select: { id: true, digest: true, manifest: true },
  });
  const validation = validatePipelinePackageManifest(packageRow?.manifest);
  if (!packageRow || !validation.ok) {
    throw new AutomationCatalogError(
      400,
      'INVALID_PACKAGE',
      'Package must come from an Automation share you own',
      [
        {
          path: 'packageDigest',
          code: 'invalid_package',
          message: 'Select a package from one of your Automation shares',
        },
      ],
    );
  }
  const manifest: PipelinePackageManifestV1 = JSON.parse(
    JSON.stringify(packageRow.manifest),
  );
  return { id: packageRow.id, digest: packageRow.digest, manifest };
}

async function resolveBrands(
  tx: Prisma.TransactionClient,
  brands: CreateAutomationBody['brands'] | undefined,
) {
  if (brands === undefined) return undefined;
  const rows = await tx.brand.findMany({
    where: { key: { in: brands.map((brand) => brand.externalId) } },
    select: { id: true, key: true },
  });
  return brands.map((brand, index) => {
    const row = rows.find((candidate) => candidate.key === brand.externalId);
    if (!row) {
      throw new AutomationCatalogError(
        400,
        'INVALID_REQUEST',
        'Unknown brand',
        [
          {
            path: `brands.${String(index)}.externalId`,
            code: 'unknown_brand',
            message: 'Brand does not exist',
          },
        ],
      );
    }
    return { brandId: row.id, active: brand.active ?? null };
  });
}

function translateUnique(error: unknown): never {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  ) {
    throw new AutomationCatalogError(
      409,
      'DUPLICATE_AUTOMATION',
      'A curated automation with this key or upstream identity already exists',
    );
  }
  throw error;
}

async function extractMetadata(
  tx: Prisma.TransactionClient,
  automation: unknown,
  packageDigest?: string,
  packageManifest?: PipelinePackageManifestV1,
): Promise<ValidatedCuratedAutomation> {
  // Every create and update that carries a package runs this before its
  // link is saved, a package-only update included (CAN-5782).
  if (
    packageManifest !== undefined &&
    (await packageDeclaresWorkflowTrigger(tx, packageManifest))
  )
    throw new AutomationCatalogError(
      400,
      'INVALID_AUTOMATION',
      'Automation validation failed',
      [
        {
          path: 'packageDigest',
          code: 'invalid_trigger',
          message: CURATED_PACKAGE_WORKFLOW_TRIGGER_MESSAGE,
        },
      ],
    );
  try {
    return await validateCuratedAutomation(automation, {
      ...(packageDigest ? { packageDigest } : {}),
      ...(packageManifest ? { packageManifest } : {}),
      findCuratedPipeline: (key) =>
        tx.curatedPipeline.findUnique({
          where: { key },
          select: { id: true, key: true },
        }),
    });
  } catch (error) {
    if (error instanceof CuratedAutomationValidationError) {
      throw new AutomationCatalogError(
        400,
        'INVALID_AUTOMATION',
        'Automation validation failed',
        error.issues,
      );
    }
    throw error;
  }
}

/**
 * Refuses storing a chat document the guard retires (CAN-6455), as an issue
 * on the action, like the validator's.
 */
async function assertNotRetiredChatForm(
  metadata: ValidatedCuratedAutomation,
): Promise<void> {
  if (await isRetiredChatFormAutomation(metadata.automation)) {
    throw new AutomationCatalogError(
      400,
      'INVALID_AUTOMATION',
      'Automation validation failed',
      [
        {
          path: 'automation.action.type',
          code: 'chat_form_retired',
          message:
            'Use the workflow form an updated app shares for this automation',
        },
      ],
    );
  }
}

function persistenceMetadata(metadata: ValidatedCuratedAutomation) {
  return {
    name: metadata.name,
    shortDescription: metadata.shortDescription,
    icon: metadata.icon,
    triggerKind: metadata.triggerKind,
    cronExpression: metadata.cronExpression,
    actionType: metadata.actionType,
    pipelineSource: metadata.pipelineSource,
    pluginCount: metadata.pluginCount,
    contentHash: metadata.contentHash,
    contentSizeBytes: metadata.contentSizeBytes,
  };
}

export async function createCuratedAutomation(
  input: CreateAutomationBody,
  adminId: number,
) {
  const { automation, brands, packageDigest, ...fields } = input;
  try {
    const row = await prisma.$transaction(async (tx) => {
      const links = await resolveBrands(tx, brands);
      const packageRow = packageDigest
        ? await resolveOwnedPackage(tx, packageDigest, adminId)
        : undefined;
      const metadata = await extractMetadata(
        tx,
        automation,
        packageRow?.digest,
        packageRow?.manifest,
      );
      await assertNotRetiredChatForm(metadata);
      return tx.curatedAutomation.create({
        data: {
          ...fields,
          rawAutomation: inputJson(metadata.automation),
          ...persistenceMetadata(metadata),
          ...(metadata.referencedCuratedPipelineId === null
            ? {}
            : {
                referencedCuratedPipeline: {
                  connect: { id: metadata.referencedCuratedPipelineId },
                },
              }),
          ...(links ? { brands: { create: links } } : {}),
          ...(packageRow
            ? { packageLink: { create: { packageId: packageRow.id } } }
            : {}),
        },
        select: ADMIN_AUTOMATION_CATALOG_SELECT,
      });
    });
    logger.info('Created curated automation', {
      adminId,
      key: row.key,
      revision: row.revision,
      contentHash: row.contentHash,
    });
    return toAdminAutomationCatalogSummary(row);
  } catch (error) {
    translateUnique(error);
  }
}

export async function updateCuratedAutomation(
  key: string,
  input: UpdateAutomationBody,
  expectedRevision: number,
  adminId: number,
  deactivate = false,
) {
  readAutomationKey(key);
  const { automation, brands, packageDigest, ...fields } = input;
  try {
    const row = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM curated_automations WHERE key = ${key} FOR UPDATE`;
      const existing = await tx.curatedAutomation.findUnique({
        where: { key },
        select: {
          id: true,
          revision: true,
          contentHash: true,
          rawAutomation: true,
          packageLink: {
            select: {
              package: {
                select: { id: true, digest: true, manifest: true },
              },
            },
          },
        },
      });
      if (!existing) {
        throw new AutomationCatalogError(
          404,
          'NOT_FOUND',
          'Curated automation not found',
        );
      }
      if (existing.revision !== expectedRevision) {
        throw new AutomationCatalogError(
          412,
          'REVISION_CONFLICT',
          'This automation changed. Reload it before saving.',
          [
            {
              path: 'revision',
              code: 'stale_revision',
              message: 'Reload the latest revision before retrying',
            },
          ],
        );
      }
      const links = await resolveBrands(tx, brands);
      const effectiveDigest =
        packageDigest === undefined
          ? existing.packageLink?.package.digest
          : (packageDigest ?? undefined);
      const existingPackage = existing.packageLink?.package;
      const packageRow = effectiveDigest
        ? existingPackage?.digest === effectiveDigest
          ? (() => {
              const validation = validatePipelinePackageManifest(
                existingPackage.manifest,
              );
              if (!validation.ok) {
                throw new AutomationCatalogError(
                  400,
                  'INVALID_PACKAGE',
                  'Stored package manifest is invalid',
                );
              }
              const manifest: PipelinePackageManifestV1 = JSON.parse(
                JSON.stringify(existingPackage.manifest),
              );
              return {
                id: existingPackage.id,
                digest: existingPackage.digest,
                manifest,
              };
            })()
          : await resolveOwnedPackage(tx, effectiveDigest, adminId)
        : undefined;
      const metadata = await extractMetadata(
        tx,
        automation ?? existing.rawAutomation,
        packageRow?.digest,
        packageRow?.manifest,
      );
      if (
        automation !== undefined &&
        metadata.contentHash !== existing.contentHash
      )
        await assertNotRetiredChatForm(metadata);
      if (packageDigest === null) {
        await tx.curatedAutomationPackageLink.deleteMany({
          where: { curatedAutomationId: existing.id },
        });
      }
      const data: Prisma.CuratedAutomationUpdateInput = {
        ...fields,
        ...persistenceMetadata(metadata),
        revision: { increment: 1 },
        ...(automation === undefined
          ? {}
          : { rawAutomation: inputJson(metadata.automation) }),
        referencedCuratedPipeline:
          metadata.referencedCuratedPipelineId === null
            ? { disconnect: true }
            : { connect: { id: metadata.referencedCuratedPipelineId } },
        ...(links ? { brands: { deleteMany: {}, create: links } } : {}),
        ...(packageDigest === undefined || packageDigest === null
          ? {}
          : packageRow
            ? {
                packageLink: {
                  upsert: {
                    create: { packageId: packageRow.id },
                    update: { packageId: packageRow.id },
                  },
                },
              }
            : {}),
      };
      if (deactivate) {
        data.active = false;
        data.brands = { updateMany: { where: {}, data: { active: false } } };
      }
      return tx.curatedAutomation.update({
        where: { id: existing.id },
        data,
        select: ADMIN_AUTOMATION_CATALOG_SELECT,
      });
    });
    logger.info(
      deactivate
        ? 'Deactivated curated automation'
        : 'Updated curated automation',
      { adminId, key, revision: row.revision, contentHash: row.contentHash },
    );
    return toAdminAutomationCatalogSummary(row);
  } catch (error) {
    translateUnique(error);
  }
}
