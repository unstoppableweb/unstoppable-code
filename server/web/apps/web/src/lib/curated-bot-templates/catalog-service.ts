import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../generated/client';
import {
  BOT_TEMPLATE_CATALOG_API_VERSION,
  validateBotTemplateContent,
  type CuratedBotTemplateListResponse,
  type CuratedBotTemplateSummary,
} from '@canopy/protocol/bots/bot-template-catalog';
import { catalogKeySchema } from '@/lib/curated-pipelines/admin/schemas';
import { invalidBotTemplateRequest } from './admin-schemas';

const logger = loggerFor('curated-bot-template-catalog');

const CATALOG_SELECT = {
  key: true,
  content: true,
  contentHash: true,
  contentVersion: true,
  popular: true,
  sortOrder: true,
  revision: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CuratedBotTemplateSelect;

type Row = Prisma.CuratedBotTemplateGetPayload<{
  select: typeof CATALOG_SELECT;
}>;

interface Cursor {
  popular: boolean;
  sortOrder: number;
  key: string;
}

/**
 * A brand sees an entry only through its link: `true` shows it, `false`
 * hides it, `null` follows the entry's `active`. No link, nothing shown.
 */
export function curatedBotTemplateVisibility(
  brand: string,
): Prisma.CuratedBotTemplateWhereInput {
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

const invalid = (path: string, message: string): never =>
  invalidBotTemplateRequest([{ path, code: 'invalid_value', message }]);

function readCursor(raw: string): Cursor {
  try {
    if (raw.length > 512) throw new Error('long');
    const value: unknown = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    );
    if (
      typeof value === 'object' &&
      value !== null &&
      'popular' in value &&
      'sortOrder' in value &&
      'key' in value &&
      typeof value.popular === 'boolean' &&
      typeof value.sortOrder === 'number' &&
      Number.isSafeInteger(value.sortOrder) &&
      Math.abs(value.sortOrder) <= 1000000 &&
      typeof value.key === 'string' &&
      catalogKeySchema.safeParse(value.key).success
    )
      return {
        popular: value.popular,
        sortOrder: value.sortOrder,
        key: value.key,
      };
  } catch {
    // Reported below with a fixed message.
  }
  return invalid('cursor', 'Invalid pagination cursor');
}

/**
 * Reads `limit` (1 to 100, default 25), `cursor` and `q`. Refusals name the
 * parameter only when it is one of these, with fixed messages: a refusal
 * never repeats what was sent.
 */
function parseQuery(search: URLSearchParams) {
  const allowed = new Set(['limit', 'cursor', 'q']);
  for (const name of new Set(search.keys()))
    if (!allowed.has(name) || search.getAll(name).length !== 1)
      invalid('(query)', 'Unknown or repeated query parameter');
  const rawLimit = search.get('limit') ?? '25';
  const limit = /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > 100)
    invalid('limit', 'Must be an integer between 1 and 100');
  const cursor = search.get('cursor');
  const q = search.get('q')?.trim() ?? '';
  if (q.length > 64) invalid('q', 'Search is too long');
  return {
    limit,
    cursor: cursor === null ? undefined : readCursor(cursor),
    q,
  };
}

/**
 * The row as served, or `null` when its stored content no longer passes the
 * validator or no longer hashes to `contentHash`. jsonb reorders keys, so the
 * content is re-canonicalized from the stored value.
 */
function toSummary(row: Row): CuratedBotTemplateSummary | null {
  const result = validateBotTemplateContent(row.content, '');
  if (
    !result.ok ||
    createHash('sha256').update(result.json).digest('hex') !== row.contentHash
  ) {
    logger.warn('Left out a curated Bot template that fails validation', {
      key: row.key,
    });
    return null;
  }
  return {
    key: row.key,
    content: result.content,
    contentHash: row.contentHash,
    contentVersion: row.contentVersion,
    popular: row.popular,
    sortOrder: row.sortOrder,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The templates `brand` sees: popular first, then `sortOrder`, then key. */
export async function listCuratedBotTemplates(
  brand: string,
  search: URLSearchParams,
): Promise<CuratedBotTemplateListResponse> {
  const query = parseQuery(search);
  const filters: Prisma.CuratedBotTemplateWhereInput[] = [
    curatedBotTemplateVisibility(brand),
  ];
  if (query.q)
    filters.push({
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { description: { contains: query.q, mode: 'insensitive' } },
        { key: { contains: query.q, mode: 'insensitive' } },
      ],
    });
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
  const rows = await prisma.curatedBotTemplate.findMany({
    where: { AND: filters },
    orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { key: 'asc' }],
    take: query.limit + 1,
    select: CATALOG_SELECT,
  });
  const page = rows.slice(0, query.limit);
  // The cursor follows the stored rows, so a left-out row never ends paging.
  const last = page.at(-1);
  return {
    version: BOT_TEMPLATE_CATALOG_API_VERSION,
    data: page.flatMap((row) => toSummary(row) ?? []),
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(
            JSON.stringify({
              popular: last.popular,
              sortOrder: last.sortOrder,
              key: last.key,
            }),
          ).toString('base64url')
        : null,
  };
}
