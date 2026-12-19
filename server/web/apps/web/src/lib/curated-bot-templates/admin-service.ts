import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../generated/client';
import {
  BOT_TEMPLATE_CATALOG_API_VERSION,
  validateBotTemplateContent,
  type AdminCuratedBotTemplate,
  type AdminCuratedBotTemplateListResponse,
} from '@canopy/protocol/bots/bot-template-catalog';
import { PipelineCatalogError } from '@/lib/curated-pipelines/admin/errors';
import { catalogKeySchema } from '@/lib/curated-pipelines/admin/schemas';
import {
  invalidBotTemplateRequest,
  readBotTemplateKey,
  type CreateBotTemplateBody,
  type UpdateBotTemplateBody,
} from './admin-schemas';

const logger = loggerFor('curated-bot-template-admin');

const ADMIN_SELECT = {
  key: true,
  content: true,
  contentHash: true,
  contentVersion: true,
  popular: true,
  sortOrder: true,
  revision: true,
  active: true,
  internalNotes: true,
  createdAt: true,
  updatedAt: true,
  brands: {
    select: { active: true, brand: { select: { key: true, name: true } } },
    orderBy: { brand: { key: 'asc' } },
  },
} satisfies Prisma.CuratedBotTemplateSelect;

type AdminRow = Prisma.CuratedBotTemplateGetPayload<{
  select: typeof ADMIN_SELECT;
}>;

function toAdminTemplate(row: AdminRow): AdminCuratedBotTemplate {
  const { brands, createdAt, updatedAt, ...fields } = row;
  return {
    ...fields,
    brands: brands.map((link) => ({
      externalId: link.brand.key,
      name: link.brand.name,
      active: link.active,
    })),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function notFound(): never {
  throw new PipelineCatalogError(404, 'NOT_FOUND', 'Bot template not found');
}

/** Validates the content and derives every stored field from it. */
export function deriveBotTemplateFields(template: unknown) {
  const result = validateBotTemplateContent(template);
  if (!result.ok) {
    throw new PipelineCatalogError(
      400,
      'INVALID_TEMPLATE',
      'Template validation failed',
      result.issues,
    );
  }
  const content: Prisma.InputJsonValue = JSON.parse(result.json);
  return {
    content,
    name: result.content.name,
    description: result.content.description,
    contentHash: createHash('sha256').update(result.json).digest('hex'),
  };
}

async function resolveBrands(
  tx: Prisma.TransactionClient,
  brands: ReadonlyArray<{ externalId: string; active?: boolean | null }>,
) {
  const rows = await tx.brand.findMany({
    where: { key: { in: brands.map((brand) => brand.externalId) } },
    select: { id: true, key: true },
  });
  return brands.map((brand, index) => {
    const row = rows.find((candidate) => candidate.key === brand.externalId);
    if (!row)
      invalidBotTemplateRequest([
        {
          path: `brands.${String(index)}.externalId`,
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
  ) {
    throw new PipelineCatalogError(
      409,
      'DUPLICATE_TEMPLATE',
      'A Bot template with this key already exists',
    );
  }
  throw error;
}

/** Creates an inactive entry; derived fields come from the content alone. */
export async function createCuratedBotTemplate(
  input: CreateBotTemplateBody,
  adminId: number,
): Promise<AdminCuratedBotTemplate> {
  const { template, brands, ...fields } = input;
  const derived = deriveBotTemplateFields(template);
  try {
    const row = await prisma.$transaction(async (tx) =>
      tx.curatedBotTemplate.create({
        data: {
          ...fields,
          ...derived,
          active: false,
          brands: { create: await resolveBrands(tx, brands) },
        },
        select: ADMIN_SELECT,
      }),
    );
    logger.info('Created curated Bot template', {
      adminId,
      key: row.key,
      revision: row.revision,
      contentHash: row.contentHash,
    });
    return toAdminTemplate(row);
  } catch (error) {
    translateUnique(error);
  }
}

/**
 * Applies `input` when the stored revision is still `expectedRevision`,
 * compared under the row lock. `contentVersion` moves only with the content
 * hash. `deactivate` turns the entry and every brand link off.
 */
export async function updateCuratedBotTemplate(
  key: string,
  input: UpdateBotTemplateBody,
  expectedRevision: number,
  adminId: number,
  deactivate = false,
): Promise<AdminCuratedBotTemplate> {
  readBotTemplateKey(key);
  const { template, brands, ...fields } = input;
  const derived =
    template === undefined ? undefined : deriveBotTemplateFields(template);
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM curated_bot_templates WHERE key = ${key} FOR UPDATE`;
    const existing = await tx.curatedBotTemplate.findUnique({
      where: { key },
      select: { id: true, revision: true, contentHash: true },
    });
    if (!existing) notFound();
    if (existing.revision !== expectedRevision) {
      throw new PipelineCatalogError(
        412,
        'REVISION_CONFLICT',
        'This Bot template changed. Reload it before saving.',
        [
          {
            path: 'revision',
            code: 'stale_revision',
            message: 'Reload the latest revision before retrying',
          },
        ],
      );
    }
    const data: Prisma.CuratedBotTemplateUpdateInput = {
      ...fields,
      ...derived,
      revision: { increment: 1 },
      ...(derived !== undefined && derived.contentHash !== existing.contentHash
        ? { contentVersion: { increment: 1 } }
        : {}),
      ...(brands === undefined
        ? {}
        : {
            brands: { deleteMany: {}, create: await resolveBrands(tx, brands) },
          }),
    };
    if (deactivate) {
      data.active = false;
      data.brands = { updateMany: { where: {}, data: { active: false } } };
    }
    return tx.curatedBotTemplate.update({
      where: { id: existing.id },
      data,
      select: ADMIN_SELECT,
    });
  });
  logger.info(
    deactivate
      ? 'Deactivated curated Bot template'
      : 'Updated curated Bot template',
    { adminId, key, revision: row.revision, contentHash: row.contentHash },
  );
  return toAdminTemplate(row);
}

export async function getAdminCuratedBotTemplate(
  key: string,
): Promise<AdminCuratedBotTemplate> {
  const row = await prisma.curatedBotTemplate.findUnique({
    where: { key: readBotTemplateKey(key) },
    select: ADMIN_SELECT,
  });
  if (!row) notFound();
  return toAdminTemplate(row);
}

/** Key order; `cursor` is the last key of the previous page. */
export async function listAdminCuratedBotTemplates(
  search: URLSearchParams,
): Promise<AdminCuratedBotTemplateListResponse> {
  const allowed = new Set(['limit', 'cursor', 'includeInactive']);
  const invalid = (path: string, message: string): never =>
    invalidBotTemplateRequest([{ path, code: 'invalid_value', message }]);
  for (const name of new Set(search.keys()))
    if (!allowed.has(name) || search.getAll(name).length !== 1)
      invalid('(query)', 'Unknown or repeated query parameter');
  const rawLimit = search.get('limit') ?? '25';
  const limit = /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > 100)
    invalid('limit', 'Must be an integer between 1 and 100');
  const cursor = search.get('cursor');
  if (cursor !== null && !catalogKeySchema.safeParse(cursor).success)
    invalid('cursor', 'Invalid pagination cursor');
  const includeInactive = search.get('includeInactive') ?? 'false';
  if (includeInactive !== 'true' && includeInactive !== 'false')
    invalid('includeInactive', 'Must be true or false');
  const rows = await prisma.curatedBotTemplate.findMany({
    where: {
      ...(includeInactive === 'true' ? {} : { active: true }),
      ...(cursor === null ? {} : { key: { gt: cursor } }),
    },
    orderBy: { key: 'asc' },
    take: limit + 1,
    select: ADMIN_SELECT,
  });
  const page = rows.slice(0, limit);
  return {
    version: BOT_TEMPLATE_CATALOG_API_VERSION,
    data: page.map(toAdminTemplate),
    nextCursor: rows.length > limit ? (page.at(-1)?.key ?? null) : null,
  };
}
