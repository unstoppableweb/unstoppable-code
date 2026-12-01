import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import {
  validateCuratedPipeline,
  PipelineCatalogValidationError,
} from '@canopy/pipeline-interop';
import type { Prisma } from '../../../../generated/client';
import {
  validatePipelinePackageManifest,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import {
  ADMIN_PIPELINE_CATALOG_SELECT,
  toAdminCatalogSummary,
} from '../catalog-service';
import type { CreatePipelineBody, UpdatePipelineBody } from './schemas';
import { readPipelineKey } from './schemas';
import { PipelineCatalogError } from './errors';
import {
  CURATED_PACKAGE_WORKFLOW_TRIGGER_MESSAGE,
  packageDeclaresWorkflowTrigger,
} from '@/lib/pipelines/package-child-triggers';
const logger = loggerFor('curated-pipeline-admin');
const triggers = {
  dispatch: 'DISPATCH',
  plan_ready: 'PLAN_READY',
  task_ready: 'TASK_READY',
  workflow: 'WORKFLOW',
} as const;
export function extractCatalogMetadata(
  rawPipeline: string,
  packageManifest?: PipelinePackageManifestV1,
) {
  try {
    const extracted = validateCuratedPipeline(rawPipeline, { packageManifest });
    return {
      ...extracted,
      triggerTypes: extracted.triggerTypes.map((type) => triggers[type]),
      contentHash: createHash('sha256')
        .update(rawPipeline, 'utf8')
        .digest('hex'),
    };
  } catch (error) {
    if (error instanceof PipelineCatalogValidationError)
      throw new PipelineCatalogError(
        400,
        'INVALID_PIPELINE',
        'Pipeline validation failed',
        error.issues,
      );
    throw error;
  }
}
async function resolveOwnedPackage(
  tx: Prisma.TransactionClient,
  digest: string,
  adminId: number,
  contentHash: string,
) {
  const packageRow = await tx.pipelinePackage.findFirst({
    where: {
      digest,
      pipelineLinks: { some: { pipeline: { createdByUserId: adminId } } },
    },
    select: {
      id: true,
      digest: true,
      pipelineContentHash: true,
      manifest: true,
    },
  });
  const validation = validatePipelinePackageManifest(packageRow?.manifest);
  if (
    !packageRow ||
    packageRow.pipelineContentHash !== contentHash ||
    !validation.ok
  ) {
    throw new PipelineCatalogError(
      400,
      'INVALID_PACKAGE',
      'Package must come from a pipeline share you own and match this definition',
      [
        {
          path: 'packageDigest',
          code: 'invalid_package',
          message: 'Select a matching package from one of your pipeline shares',
        },
      ],
    );
  }
  const manifest = packageRow.manifest as unknown as PipelinePackageManifestV1;
  // Before any package link is saved, a package-only update included.
  if (await packageDeclaresWorkflowTrigger(tx, manifest))
    throw new PipelineCatalogError(
      400,
      'INVALID_PIPELINE',
      'Pipeline validation failed',
      [
        {
          path: 'packageDigest',
          code: 'invalid_trigger',
          message: CURATED_PACKAGE_WORKFLOW_TRIGGER_MESSAGE,
        },
      ],
    );
  return { ...packageRow, manifest };
}
async function resolveBrands(
  tx: Prisma.TransactionClient,
  brands: CreatePipelineBody['brands'] | undefined,
) {
  if (brands === undefined) return undefined;
  const rows = await tx.brand.findMany({
    where: { key: { in: brands.map((brand) => brand.externalId) } },
    select: { id: true, key: true },
  });
  return brands.map((brand, index) => {
    const row = rows.find((row) => row.key === brand.externalId);
    if (!row)
      throw new PipelineCatalogError(400, 'INVALID_REQUEST', 'Unknown brand', [
        {
          path: `brands.${index}.externalId`,
          code: 'unknown_brand',
          message: 'Brand does not exist',
        },
      ]);
    return { brandId: row.id, active: brand.active ?? null };
  });
}
function translateUnique(error: unknown): never {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  )
    throw new PipelineCatalogError(
      409,
      'DUPLICATE_PIPELINE',
      'A curated pipeline with this key or upstream identity already exists',
    );
  throw error;
}
export async function createCuratedPipeline(
  input: CreatePipelineBody,
  adminId: number,
) {
  const { rawPipeline, brands, packageDigest, ...fields } = input;
  const definitionOnlyMetadata = packageDigest
    ? undefined
    : extractCatalogMetadata(rawPipeline);
  try {
    const row = await prisma.$transaction(async (tx) => {
      const links = await resolveBrands(tx, brands);
      const contentHash = createHash('sha256')
        .update(rawPipeline, 'utf8')
        .digest('hex');
      const packageRow = packageDigest
        ? await resolveOwnedPackage(tx, packageDigest, adminId, contentHash)
        : undefined;
      const metadata =
        definitionOnlyMetadata ??
        extractCatalogMetadata(rawPipeline, packageRow?.manifest);
      return tx.curatedPipeline.create({
        data: {
          ...fields,
          rawPipeline,
          ...metadata,
          ...(links ? { brands: { create: links } } : {}),
          ...(packageRow
            ? { packageLink: { create: { packageId: packageRow.id } } }
            : {}),
        },
        select: ADMIN_PIPELINE_CATALOG_SELECT,
      });
    });
    logger.info('Created curated pipeline', {
      adminId,
      key: row.key,
      revision: row.revision,
      contentHash: row.contentHash,
    });
    return toAdminCatalogSummary(row);
  } catch (error) {
    translateUnique(error);
  }
}
/** Row lock + revision comparison prevent metadata/content and brand updates from interleaving. */
export async function updateCuratedPipeline(
  key: string,
  input: UpdatePipelineBody,
  expectedRevision: number,
  adminId: number,
  deactivate = false,
) {
  readPipelineKey(key);
  const { rawPipeline, brands, packageDigest, ...fields } = input;
  const definitionOnlyMetadata =
    rawPipeline !== undefined && !packageDigest
      ? extractCatalogMetadata(rawPipeline)
      : undefined;
  try {
    const row = await prisma.$transaction(async (tx) => {
      // Parameterized tagged SQL; public identifiers never become SQL fragments.
      await tx.$queryRaw`SELECT id FROM curated_pipelines WHERE key = ${key} FOR UPDATE`;
      const existing: {
        id: number;
        revision: number;
        rawPipeline?: string;
      } | null = packageDigest
        ? await tx.curatedPipeline.findUnique({
            where: { key },
            select: { id: true, revision: true, rawPipeline: true },
          })
        : await tx.curatedPipeline.findUnique({
            where: { key },
            select: { id: true, revision: true },
          });
      if (!existing)
        throw new PipelineCatalogError(
          404,
          'NOT_FOUND',
          'Curated pipeline not found',
        );
      if (existing.revision !== expectedRevision)
        throw new PipelineCatalogError(
          412,
          'REVISION_CONFLICT',
          'This pipeline changed. Reload it before saving.',
          [
            {
              path: 'revision',
              code: 'stale_revision',
              message: 'Reload the latest revision before retrying',
            },
          ],
        );
      const links = await resolveBrands(tx, brands);
      let packageRow;
      let metadata = definitionOnlyMetadata;
      if (packageDigest) {
        const effectiveRawPipeline = rawPipeline ?? existing.rawPipeline;
        if (!effectiveRawPipeline) {
          throw new PipelineCatalogError(
            400,
            'INVALID_PACKAGE',
            'The pipeline definition is unavailable for package validation',
          );
        }
        const contentHash = createHash('sha256')
          .update(effectiveRawPipeline, 'utf8')
          .digest('hex');
        packageRow = await resolveOwnedPackage(
          tx,
          packageDigest,
          adminId,
          contentHash,
        );
        if (rawPipeline !== undefined && metadata === undefined) {
          metadata = extractCatalogMetadata(
            rawPipeline,
            packageRow?.manifest as unknown as
              | PipelinePackageManifestV1
              | undefined,
          );
        }
      }
      if (
        packageDigest === null ||
        (rawPipeline !== undefined && packageDigest === undefined)
      ) {
        await tx.curatedPipelinePackageLink.deleteMany({
          where: { curatedPipelineId: existing.id },
        });
      }
      const data: Prisma.CuratedPipelineUpdateInput = {
        ...fields,
        revision: { increment: 1 },
        ...(rawPipeline === undefined ? {} : { rawPipeline, ...metadata }),
        ...(links ? { brands: { deleteMany: {}, create: links } } : {}),
        ...(packageDigest === undefined
          ? {}
          : packageDigest === null
            ? {}
            : {
                packageLink: {
                  upsert: {
                    create: { packageId: packageRow!.id },
                    update: { packageId: packageRow!.id },
                  },
                },
              }),
      };
      if (deactivate) {
        data.active = false;
        data.brands = { updateMany: { where: {}, data: { active: false } } };
      }
      return tx.curatedPipeline.update({
        where: { id: existing.id },
        data,
        select: ADMIN_PIPELINE_CATALOG_SELECT,
      });
    });
    logger.info(
      deactivate ? 'Deactivated curated pipeline' : 'Updated curated pipeline',
      { adminId, key, revision: row.revision, contentHash: row.contentHash },
    );
    return toAdminCatalogSummary(row);
  } catch (error) {
    translateUnique(error);
  }
}
