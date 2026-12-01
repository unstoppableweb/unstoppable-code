import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  AUTOMATION_CATALOG_API_VERSION,
  type AdminCuratedAutomationDetail,
  type AdminCuratedAutomationListResponse,
  type AdminCuratedAutomationSummary,
  type CuratedAutomationDetail,
  type CuratedAutomationListResponse,
  type CuratedAutomationSummary,
} from '@canopy/protocol/automation-catalog';
import type {
  SharedAutomationActionType,
  SharedAutomationDocument,
} from '@canopy/protocol/automations';
import {
  AutomationParseError,
  parseSharedAutomation,
} from '@/lib/automations/automation-parser';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { AutomationCatalogError, invalidAutomationField } from './admin/errors';
import { readAutomationKey } from './admin/schemas';

/** Deliberately excludes rawAutomation so list queries cannot hydrate documents. */
export const AUTOMATION_CATALOG_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  icon: true,
  triggerKind: true,
  cronExpression: true,
  actionType: true,
  pipelineSource: true,
  referencedCuratedPipeline: { select: { key: true } },
  pluginCount: true,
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
} satisfies Prisma.CuratedAutomationSelect;

export const ADMIN_AUTOMATION_CATALOG_SELECT = {
  ...AUTOMATION_CATALOG_SELECT,
  active: true,
  source: true,
  sourceId: true,
  internalNotes: true,
  brands: {
    select: { active: true, brand: { select: { key: true, name: true } } },
    orderBy: { brand: { key: 'asc' } },
  },
} satisfies Prisma.CuratedAutomationSelect;

type Row = Prisma.CuratedAutomationGetPayload<{
  select: typeof AUTOMATION_CATALOG_SELECT;
}>;
type AdminRow = Prisma.CuratedAutomationGetPayload<{
  select: typeof ADMIN_AUTOMATION_CATALOG_SELECT;
}>;

const ACTION_TYPES: SharedAutomationActionType[] = [
  'app_advisor_prompt',
  'standalone_prompt',
  'worktree_prompt',
  'worktree_pipeline',
];

function actionType(value: string): SharedAutomationActionType {
  const matched = ACTION_TYPES.find((candidate) => candidate === value);
  if (!matched) throw new Error('Invalid persisted automation action type');
  return matched;
}

export function toAutomationCatalogSummary(row: Row): CuratedAutomationSummary {
  if (row.triggerKind !== 'cron') {
    throw new Error('Invalid persisted automation trigger kind');
  }
  if (
    row.pipelineSource !== null &&
    row.pipelineSource !== 'bundled' &&
    row.pipelineSource !== 'inline' &&
    row.pipelineSource !== 'curated'
  ) {
    throw new Error('Invalid persisted automation pipeline source');
  }
  const { referencedCuratedPipeline, ...metadata } = row;
  return {
    ...metadata,
    triggerKind: 'cron',
    actionType: actionType(row.actionType),
    pipelineSource: row.pipelineSource,
    referencedCuratedPipelineKey: referencedCuratedPipeline?.key ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toAdminAutomationCatalogSummary(
  row: AdminRow,
): AdminCuratedAutomationSummary {
  const { brands, active, source, sourceId, internalNotes, ...summary } = row;
  return {
    ...toAutomationCatalogSummary(summary),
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

function ownBrandVisibility(brand: string): Prisma.CuratedAutomationWhereInput {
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

function pipelineBrandVisibility(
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

export function curatedAutomationVisibility(
  brand: string,
): Prisma.CuratedAutomationWhereInput {
  return {
    AND: [
      ownBrandVisibility(brand),
      {
        OR: [
          { referencedCuratedPipelineId: null },
          {
            referencedCuratedPipeline: {
              is: pipelineBrandVisibility(brand),
            },
          },
        ],
      },
    ],
  };
}

interface ListQuery {
  limit: number;
  cursor?: { popular: boolean; sortOrder: number; key: string };
  q?: string;
  category?: string;
  actionType?: SharedAutomationActionType;
  brand?: string;
  includeInactive: boolean;
}

export function parseAutomationCatalogQuery(
  search: URLSearchParams,
  admin = false,
): ListQuery {
  const allowed = new Set([
    'limit',
    'cursor',
    'q',
    'category',
    'actionType',
    ...(admin ? ['brand', 'includeInactive'] : []),
  ]);
  for (const key of search.keys()) {
    if (!allowed.has(key) || search.getAll(key).length !== 1) {
      invalidAutomationField(key, 'Unknown or repeated query parameter');
    }
  }
  const rawLimit = search.get('limit') ?? '25';
  if (
    !/^\d+$/.test(rawLimit) ||
    Number(rawLimit) < 1 ||
    Number(rawLimit) > 100
  ) {
    invalidAutomationField('limit', 'Must be an integer between 1 and 100');
  }
  const query: ListQuery = { limit: Number(rawLimit), includeInactive: false };
  for (const key of ['q', 'category', 'brand'] as const) {
    const value = search.get(key)?.trim();
    if (value) {
      if (value.length > (key === 'q' ? 256 : 64)) {
        invalidAutomationField(key, 'Query is too long');
      }
      query[key] = key === 'category' ? value.toLowerCase() : value;
    }
  }
  const action = search.get('actionType');
  if (action) {
    const value = ACTION_TYPES.find((candidate) => candidate === action);
    if (!value) invalidAutomationField('actionType', 'Unsupported action type');
    query.actionType = value;
  }
  const inactive = search.get('includeInactive');
  if (inactive !== null) {
    if (inactive !== 'true' && inactive !== 'false') {
      invalidAutomationField('includeInactive', 'Must be true or false');
    }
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
      ) {
        throw new Error();
      }
      readAutomationKey(value.key);
      query.cursor = {
        key: value.key,
        popular: value.popular,
        sortOrder: value.sortOrder,
      };
    } catch {
      invalidAutomationField('cursor', 'Invalid pagination cursor');
    }
  }
  return query;
}

function listWhere(
  query: ListQuery,
  brand?: string,
): Prisma.CuratedAutomationWhereInput {
  const filters: Prisma.CuratedAutomationWhereInput[] = [];
  if (brand) filters.push(curatedAutomationVisibility(brand));
  else {
    if (!query.includeInactive) filters.push({ active: true });
    if (query.brand) {
      filters.push({ brands: { some: { brand: { key: query.brand } } } });
    }
  }
  if (query.q) {
    filters.push({
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { shortDescription: { contains: query.q, mode: 'insensitive' } },
        { key: { contains: query.q, mode: 'insensitive' } },
      ],
    });
  }
  if (query.category) filters.push({ categories: { has: query.category } });
  if (query.actionType) filters.push({ actionType: query.actionType });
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
] satisfies Prisma.CuratedAutomationOrderByWithRelationInput[];

export async function listCuratedAutomations(
  brand: string,
  search: URLSearchParams,
): Promise<CuratedAutomationListResponse> {
  const query = parseAutomationCatalogQuery(search);
  const rows = await prisma.curatedAutomation.findMany({
    where: listWhere(query, brand),
    orderBy,
    take: query.limit + 1,
    select: AUTOMATION_CATALOG_SELECT,
  });
  return {
    version: AUTOMATION_CATALOG_API_VERSION,
    data: rows.slice(0, query.limit).map(toAutomationCatalogSummary),
    nextCursor: nextCursor(rows, query.limit),
  };
}

export async function listAdminCuratedAutomations(
  search: URLSearchParams,
): Promise<AdminCuratedAutomationListResponse> {
  const query = parseAutomationCatalogQuery(search, true);
  const rows = await prisma.curatedAutomation.findMany({
    where: listWhere(query),
    orderBy,
    take: query.limit + 1,
    select: ADMIN_AUTOMATION_CATALOG_SELECT,
  });
  return {
    version: AUTOMATION_CATALOG_API_VERSION,
    data: rows.slice(0, query.limit).map(toAdminAutomationCatalogSummary),
    nextCursor: nextCursor(rows, query.limit),
  };
}

/**
 * `raw_automation` is `jsonb`, which does not preserve key order, and the
 * protocol validator orders fields differently from the canonical form the
 * write path hashed. Re-canonicalize on read so the served bytes are the bytes
 * `contentHash` and `contentSizeBytes` cover: the desktop re-hashes the
 * document and rejects the entry on a mismatch.
 */
function automationDocument(value: unknown): SharedAutomationDocument {
  try {
    return parseSharedAutomation(value).automation;
  } catch (error) {
    if (error instanceof AutomationParseError) {
      throw new Error('Invalid persisted curated automation');
    }
    throw error;
  }
}

export async function getCuratedAutomation(
  brand: string,
  key: string,
): Promise<CuratedAutomationDetail> {
  readAutomationKey(key);
  const row = await prisma.curatedAutomation.findFirst({
    where: { key, ...curatedAutomationVisibility(brand) },
    select: {
      ...AUTOMATION_CATALOG_SELECT,
      rawAutomation: true,
      packageLink: { include: { package: true } },
    },
  });
  if (!row) {
    throw new AutomationCatalogError(
      404,
      'NOT_FOUND',
      'Curated automation not found',
    );
  }
  const { rawAutomation, packageLink, ...summary } = row;
  const packageSummary = toPipelinePackageSummary(packageLink);
  return {
    ...toAutomationCatalogSummary(summary),
    automation: automationDocument(rawAutomation),
    ...(packageSummary ? { package: packageSummary } : {}),
  };
}

export async function getAdminCuratedAutomation(
  key: string,
): Promise<AdminCuratedAutomationDetail> {
  readAutomationKey(key);
  const row = await prisma.curatedAutomation.findUnique({
    where: { key },
    select: {
      ...ADMIN_AUTOMATION_CATALOG_SELECT,
      rawAutomation: true,
      packageLink: { include: { package: true } },
    },
  });
  if (!row) {
    throw new AutomationCatalogError(
      404,
      'NOT_FOUND',
      'Curated automation not found',
    );
  }
  const { rawAutomation, packageLink, ...summary } = row;
  const packageSummary = toPipelinePackageSummary(packageLink);
  return {
    ...toAdminAutomationCatalogSummary(summary),
    automation: automationDocument(rawAutomation),
    ...(packageSummary ? { package: packageSummary } : {}),
  };
}
