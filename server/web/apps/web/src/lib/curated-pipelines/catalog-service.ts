import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  PIPELINE_EXECUTION_SCOPES,
  API_PIPELINE_TRIGGER_TYPES,
  type ApiPipelineTriggerType,
  type PipelineExecutionScope,
} from '@canopy/protocol/pipelines';
import {
  PIPELINE_CATALOG_API_VERSION,
  type CuratedPipelineSummary,
  type CuratedPipelineDetail,
  type CuratedPipelineListResponse,
  type AdminCuratedPipelineSummary,
  type AdminCuratedPipelineDetail,
  type AdminCuratedPipelineListResponse,
} from '@canopy/protocol/pipeline-catalog';
import { PipelineCatalogError, invalidField } from './admin/errors';
import { readPipelineKey } from './admin/schemas';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';

/** Deliberately scalar-only: never load rawPipeline just to discard it. */
export const PIPELINE_CATALOG_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  icon: true,
  version: true,
  triggerTypes: true,
  scopes: true,
  jobCount: true,
  stepCount: true,
  contentHash: true,
  contentSizeBytes: true,
  categories: true,
  popular: true,
  sortOrder: true,
  revision: true,
  authorName: true,
  authorUrl: true,
  docsUrl: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CuratedPipelineSelect;
export const ADMIN_PIPELINE_CATALOG_SELECT = {
  ...PIPELINE_CATALOG_SELECT,
  active: true,
  source: true,
  sourceId: true,
  internalNotes: true,
  brands: {
    select: { active: true, brand: { select: { key: true, name: true } } },
    orderBy: { brand: { key: 'asc' } },
  },
} satisfies Prisma.CuratedPipelineSelect;
type Row = Prisma.CuratedPipelineGetPayload<{
  select: typeof PIPELINE_CATALOG_SELECT;
}>;
type AdminRow = Prisma.CuratedPipelineGetPayload<{
  select: typeof ADMIN_PIPELINE_CATALOG_SELECT;
}>;
const TRIGGERS = {
  dispatch: 'DISPATCH',
  plan_ready: 'PLAN_READY',
  task_ready: 'TASK_READY',
  workflow: 'WORKFLOW',
} as const;
export function toCatalogSummary(row: Row): CuratedPipelineSummary {
  return {
    ...row,
    // A stored trigger this build doesn't know is skipped, not fatal.
    triggerTypes: row.triggerTypes.flatMap((type) =>
      API_PIPELINE_TRIGGER_TYPES.filter((key) => TRIGGERS[key] === type),
    ),
    scopes: row.scopes.map((value) => {
      const scope = PIPELINE_EXECUTION_SCOPES.find((scope) => scope === value);
      if (!scope) throw new Error('Invalid persisted pipeline scope');
      return scope;
    }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
export function toAdminCatalogSummary(
  row: AdminRow,
): AdminCuratedPipelineSummary {
  const { brands, active, source, sourceId, internalNotes, ...summary } = row;
  return {
    ...toCatalogSummary(summary),
    active,
    source,
    sourceId,
    internalNotes,
    brands: brands.map((link) => ({
      externalId: link.brand.key,
      name: link.brand.name,
      active: link.active,
    })),
  };
}
export function curatedPipelineVisibility(
  brand: string,
): Prisma.CuratedPipelineWhereInput {
  return {
    OR: [
      { brands: { some: { brand: { key: brand }, active: true } } },
      {
        active: true,
        brands: { some: { brand: { key: brand }, active: null } },
      },
    ],
  };
}
interface ListQuery {
  limit: number;
  cursor?: { popular: boolean; sortOrder: number; key: string };
  q?: string;
  category?: string;
  triggerType?: ApiPipelineTriggerType;
  scope?: PipelineExecutionScope;
  brand?: string;
  includeInactive: boolean;
}
export function parseCatalogQuery(
  search: URLSearchParams,
  admin = false,
): ListQuery {
  const allowed = new Set([
    'limit',
    'cursor',
    'q',
    'category',
    'triggerType',
    'scope',
    ...(admin ? ['brand', 'includeInactive'] : []),
  ]);
  for (const key of search.keys())
    if (!allowed.has(key) || search.getAll(key).length !== 1)
      invalidField(key, 'Unknown or repeated query parameter');
  const rawLimit = search.get('limit') ?? '25';
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100)
    invalidField('limit', 'Must be an integer between 1 and 100');
  const query: ListQuery = { limit: Number(rawLimit), includeInactive: false };
  for (const key of ['q', 'category', 'brand'] as const) {
    const value = search.get(key)?.trim();
    if (value) {
      if (value.length > (key === 'q' ? 256 : 64))
        invalidField(key, 'Query is too long');
      query[key] = key === 'category' ? value.toLowerCase() : value;
    }
  }
  const trigger = search.get('triggerType');
  if (trigger) {
    const value = API_PIPELINE_TRIGGER_TYPES.find((value) => value === trigger);
    if (!value) invalidField('triggerType', 'Unsupported trigger type');
    query.triggerType = value;
  }
  const scope = search.get('scope');
  if (scope) {
    const value = PIPELINE_EXECUTION_SCOPES.find((value) => value === scope);
    if (!value) invalidField('scope', 'Unsupported execution scope');
    query.scope = value;
  }
  const inactive = search.get('includeInactive');
  if (inactive !== null) {
    if (inactive !== 'true' && inactive !== 'false')
      invalidField('includeInactive', 'Must be true or false');
    query.includeInactive = inactive === 'true';
  }
  const cursor = search.get('cursor');
  if (cursor) {
    try {
      if (cursor.length > 2048) throw new Error();
      const value: unknown = JSON.parse(
        Buffer.from(cursor, 'base64url').toString('utf8'),
      );
      if (
        typeof value !== 'object' ||
        value === null ||
        !('key' in value) ||
        !('popular' in value) ||
        !('sortOrder' in value) ||
        typeof value.key !== 'string' ||
        typeof value.popular !== 'boolean' ||
        typeof value.sortOrder !== 'number' ||
        !Number.isSafeInteger(value.sortOrder) ||
        value.sortOrder < -1000000 ||
        value.sortOrder > 1000000
      )
        throw new Error();
      readPipelineKey(value.key);
      query.cursor = {
        key: value.key,
        popular: value.popular,
        sortOrder: value.sortOrder,
      };
    } catch {
      invalidField('cursor', 'Invalid pagination cursor');
    }
  }
  return query;
}
function listWhere(
  query: ListQuery,
  brand?: string,
): Prisma.CuratedPipelineWhereInput {
  const filters: Prisma.CuratedPipelineWhereInput[] = [];
  if (brand) filters.push(curatedPipelineVisibility(brand));
  else {
    if (!query.includeInactive) filters.push({ active: true });
    if (query.brand)
      filters.push({ brands: { some: { brand: { key: query.brand } } } });
  }
  if (query.q)
    filters.push({
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { shortDescription: { contains: query.q, mode: 'insensitive' } },
        { key: { contains: query.q, mode: 'insensitive' } },
      ],
    });
  if (query.category) filters.push({ categories: { has: query.category } });
  if (query.triggerType)
    filters.push({ triggerTypes: { has: TRIGGERS[query.triggerType] } });
  if (query.scope) filters.push({ scopes: { has: query.scope } });
  if (query.cursor) {
    const { popular, sortOrder, key } = query.cursor;
    filters.push({
      OR: [
        ...(popular ? [{ popular: false }] : []),
        { popular, sortOrder: { gt: sortOrder } },
        { popular, sortOrder, key: { gt: key } },
      ],
    });
  }
  return { AND: filters };
}
function nextCursor(rows: Row[], limit: number): string | null {
  const last = rows[limit - 1];
  return rows.length > limit && last
    ? Buffer.from(
        JSON.stringify({
          popular: last.popular,
          sortOrder: last.sortOrder,
          key: last.key,
        }),
      ).toString('base64url')
    : null;
}
const orderBy = [
  { popular: 'desc' },
  { sortOrder: 'asc' },
  { key: 'asc' },
] satisfies Prisma.CuratedPipelineOrderByWithRelationInput[];
export async function listCuratedPipelines(
  brand: string,
  search: URLSearchParams,
): Promise<CuratedPipelineListResponse> {
  const query = parseCatalogQuery(search);
  const rows = await prisma.curatedPipeline.findMany({
    where: listWhere(query, brand),
    orderBy,
    take: query.limit + 1,
    select: PIPELINE_CATALOG_SELECT,
  });
  return {
    version: PIPELINE_CATALOG_API_VERSION,
    data: rows.slice(0, query.limit).map(toCatalogSummary),
    nextCursor: nextCursor(rows, query.limit),
  };
}
export async function listAdminCuratedPipelines(
  search: URLSearchParams,
): Promise<AdminCuratedPipelineListResponse> {
  const query = parseCatalogQuery(search, true);
  const rows = await prisma.curatedPipeline.findMany({
    where: listWhere(query),
    orderBy,
    take: query.limit + 1,
    select: ADMIN_PIPELINE_CATALOG_SELECT,
  });
  return {
    version: PIPELINE_CATALOG_API_VERSION,
    data: rows.slice(0, query.limit).map(toAdminCatalogSummary),
    nextCursor: nextCursor(rows, query.limit),
  };
}
export async function getCuratedPipelineContent(
  brand: string,
  key: string,
): Promise<CuratedPipelineDetail> {
  readPipelineKey(key);
  const row = await prisma.curatedPipeline.findFirst({
    where: { key, ...curatedPipelineVisibility(brand) },
    select: {
      ...PIPELINE_CATALOG_SELECT,
      rawPipeline: true,
      packageLink: { include: { package: true } },
    },
  });
  if (!row)
    throw new PipelineCatalogError(
      404,
      'NOT_FOUND',
      'Curated workflow not found',
    );
  const { rawPipeline, packageLink, ...summary } = row;
  const packageSummary = toPipelinePackageSummary(packageLink);
  return {
    ...toCatalogSummary(summary),
    rawPipeline,
    ...(packageSummary ? { package: packageSummary } : {}),
  };
}
export async function getAdminCuratedPipeline(
  key: string,
): Promise<AdminCuratedPipelineDetail> {
  readPipelineKey(key);
  const row = await prisma.curatedPipeline.findUnique({
    where: { key },
    select: {
      ...ADMIN_PIPELINE_CATALOG_SELECT,
      rawPipeline: true,
      packageLink: { include: { package: true } },
    },
  });
  if (!row)
    throw new PipelineCatalogError(
      404,
      'NOT_FOUND',
      'Curated pipeline not found',
    );
  const { rawPipeline, packageLink, ...summary } = row;
  const packageSummary = toPipelinePackageSummary(packageLink);
  return {
    ...toAdminCatalogSummary(summary),
    rawPipeline,
    ...(packageSummary ? { package: packageSummary } : {}),
  };
}
