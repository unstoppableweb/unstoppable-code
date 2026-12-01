import { invalidateCuratedCapabilityCatalog } from '@/lib/capabilities/capability-catalog-service';
import {
  isCuratedMcpOAuthHints,
  isCuratedMcpProviderConnector,
  isCuratedMcpRequiredConfigField,
  isCuratedMcpUrlOption,
  type CuratedMcpOAuthHints,
  type CuratedMcpProviderConnector,
  type CuratedMcpRequiredConfigField,
  type CuratedMcpUrlOption,
} from '@canopy/protocol/mcp-catalog';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { invalidateDesktopOnlyCuratedMcpKeys } from '../catalog-service';
import { Prisma } from '../../../../generated/client';
import type {
  CreateCuratedMcpServerBody,
  UpdateCuratedMcpServerBody,
} from './schemas';
import { CatalogAdminServiceError } from './errors';

const logger = loggerFor('curated-mcp-catalog-admin');

const ADMIN_CATALOG_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  longDescription: true,
  tryNowPrompt: true,
  logoUrl: true,
  url: true,
  transport: true,
  oauthHints: true,
  providerConnector: true,
  availability: true,
  requiredConfigFields: true,
  urlOptions: true,
  setupInstructions: true,
  authorName: true,
  authorUrl: true,
  docsUrl: true,
  supportUrl: true,
  privacyPolicyUrl: true,
  categories: true,
  popular: true,
  recommended: true,
  active: true,
  sortOrder: true,
  source: true,
  sourceId: true,
  // INTERNAL USE ONLY: this select belongs exclusively to authenticated
  // admin services/routes. Never add internalNotes to the public select.
  internalNotes: true,
  brands: {
    select: {
      active: true,
      brand: { select: { key: true, name: true } },
    },
    orderBy: { brand: { key: 'asc' } },
  },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CuratedMcpServerSelect;

type AdminCatalogRow = Prisma.CuratedMcpServerGetPayload<{
  select: typeof ADMIN_CATALOG_SELECT;
}>;

export interface AdminCuratedMcpServerView {
  key: string;
  name: string;
  shortDescription: string;
  longDescription: string | null;
  tryNowPrompt: string | null;
  logoUrl: string | null;
  url: string;
  transport: 'HTTP';
  oauthHints: CuratedMcpOAuthHints | null;
  providerConnector: CuratedMcpProviderConnector | null;
  /** `DESKTOP` when only the desktop app can connect the server. */
  availability: 'ALL' | 'DESKTOP';
  requiredConfigFields: CuratedMcpRequiredConfigField[] | null;
  urlOptions: CuratedMcpUrlOption[] | null;
  setupInstructions: string | null;
  authorName: string | null;
  authorUrl: string | null;
  docsUrl: string | null;
  supportUrl: string | null;
  privacyPolicyUrl: string | null;
  categories: string[];
  popular: boolean;
  recommended: boolean;
  active: boolean;
  sortOrder: number;
  source: string | null;
  sourceId: string | null;
  /** INTERNAL USE ONLY. Returned only from authenticated admin routes. */
  internalNotes: string | null;
  brands: Array<{
    externalId: string;
    name: string;
    /** Null inherits the MCP server's base active value. */
    active: boolean | null;
  }>;
  createdAt: string;
  updatedAt: string;
}

function toAdminView(row: AdminCatalogRow): AdminCuratedMcpServerView {
  const normalizedHints = isCuratedMcpOAuthHints(row.oauthHints)
    ? ({
        ...(row.oauthHints.authorizationUrl !== undefined
          ? { authorizationUrl: row.oauthHints.authorizationUrl }
          : {}),
        ...(row.oauthHints.tokenUrl !== undefined
          ? { tokenUrl: row.oauthHints.tokenUrl }
          : {}),
        ...(row.oauthHints.scopes !== undefined
          ? { scopes: row.oauthHints.scopes }
          : {}),
        ...(row.oauthHints.audience !== undefined
          ? { audience: row.oauthHints.audience }
          : {}),
        ...(row.oauthHints.usePkce !== undefined
          ? { usePkce: row.oauthHints.usePkce }
          : {}),
        ...(row.oauthHints.clientId !== undefined
          ? { clientId: row.oauthHints.clientId }
          : {}),
        ...(row.oauthHints.callbackPort !== undefined
          ? { callbackPort: row.oauthHints.callbackPort }
          : {}),
      } satisfies CuratedMcpOAuthHints)
    : null;
  const hints =
    normalizedHints && Object.keys(normalizedHints).length > 0
      ? normalizedHints
      : null;
  let requiredConfigFields: CuratedMcpRequiredConfigField[] | null = null;
  if (Array.isArray(row.requiredConfigFields)) {
    const normalized: CuratedMcpRequiredConfigField[] = [];
    for (const field of row.requiredConfigFields) {
      if (!isCuratedMcpRequiredConfigField(field)) {
        requiredConfigFields = null;
        break;
      }
      normalized.push({
        kind: field.kind,
        ...(field.sourceUrl !== undefined
          ? { sourceUrl: field.sourceUrl }
          : {}),
      });
      requiredConfigFields = normalized;
    }
  }
  let urlOptions: CuratedMcpUrlOption[] | null = null;
  if (Array.isArray(row.urlOptions)) {
    const normalized: CuratedMcpUrlOption[] = [];
    for (const option of row.urlOptions) {
      if (!isCuratedMcpUrlOption(option)) {
        urlOptions = null;
        break;
      }
      normalized.push({
        url: option.url,
        label: option.label,
        ...(option.description !== undefined
          ? { description: option.description }
          : {}),
      });
      urlOptions = normalized;
    }
  }
  const { brands, ...fields } = row;
  return {
    ...fields,
    transport: 'HTTP',
    oauthHints: hints,
    // Validated on the way out for the same reason the catalog service does
    // it: a malformed connector reaching the desktop guard discards the whole
    // catalog, so a bad row degrades to "no connector" rather than taking
    // every curated server with it.
    providerConnector: isCuratedMcpProviderConnector(row.providerConnector)
      ? row.providerConnector
      : null,
    requiredConfigFields,
    urlOptions,
    brands: brands.map((link) => ({
      externalId: link.brand.key,
      name: link.brand.name,
      active: link.active,
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function jsonInput(
  value:
    | CuratedMcpOAuthHints
    | CuratedMcpProviderConnector
    | CuratedMcpRequiredConfigField[]
    | CuratedMcpUrlOption[]
    | null
    | undefined,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.DbNull;
  if (Array.isArray(value)) return value.map((item) => ({ ...item }));
  // Array members are copied rather than shared, so the stored JSON cannot
  // alias the caller's input. Narrowed with `in` rather than a cast, since the
  // two object shapes this accepts have different array fields.
  return {
    ...value,
    ...('scopes' in value && value.scopes !== undefined
      ? { scopes: [...value.scopes] }
      : {}),
    ...('providers' in value ? { providers: [...value.providers] } : {}),
  };
}

interface CatalogIdentifier {
  key: string;
}

interface BrandLinkInput {
  externalId: string;
  active?: boolean | null;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

async function requireServer(identifier: CatalogIdentifier): Promise<void> {
  const existing = await prisma.curatedMcpServer.findUnique({
    where: identifier,
    select: { id: true },
  });
  if (!existing) {
    throw new CatalogAdminServiceError(404, 'Curated MCP server not found');
  }
}

async function resolveBrandLinks(
  links: BrandLinkInput[] | undefined,
): Promise<Array<BrandLinkInput & { brandId: number }> | undefined> {
  if (links === undefined) return undefined;
  if (links.length === 0) return [];
  const brands = await prisma.brand.findMany({
    where: { key: { in: links.map((link) => link.externalId) } },
    select: { id: true, key: true },
  });
  const ids = new Map(brands.map((brand) => [brand.key, brand.id]));
  const missing = links
    .map((link) => link.externalId)
    .filter((externalId) => !ids.has(externalId));
  if (missing.length > 0) {
    throw new CatalogAdminServiceError(
      400,
      `Unknown brand external ID${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`,
    );
  }
  return links.map((link) => {
    const brandId = ids.get(link.externalId);
    if (brandId === undefined) {
      throw new CatalogAdminServiceError(
        400,
        `Unknown brand external ID: ${link.externalId}`,
      );
    }
    return { ...link, brandId };
  });
}

function brandCreates(
  links: Array<BrandLinkInput & { brandId: number }>,
): Prisma.CuratedMcpServerBrandCreateWithoutCuratedMcpServerInput[] {
  return links.map((link) => ({
    active: link.active ?? null,
    brand: { connect: { id: link.brandId } },
  }));
}

function adminWhere(options: {
  brand?: string;
  includeInactive?: boolean;
}): Prisma.CuratedMcpServerWhereInput {
  if (!options.brand) {
    return options.includeInactive ? {} : { active: true };
  }
  const brandRelation = { brand: { is: { key: options.brand } } };
  return {
    AND: [
      { brands: { some: brandRelation } },
      ...(options.includeInactive
        ? []
        : [
            {
              OR: [
                {
                  brands: {
                    some: { ...brandRelation, active: true },
                  },
                },
                {
                  active: true,
                  brands: {
                    some: { ...brandRelation, active: null },
                  },
                },
              ],
            },
          ]),
    ],
  };
}

export async function listCuratedMcpServersForAdmin(options: {
  brand?: string;
  includeInactive?: boolean;
}): Promise<AdminCuratedMcpServerView[]> {
  const rows = await prisma.curatedMcpServer.findMany({
    where: adminWhere(options),
    orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    select: ADMIN_CATALOG_SELECT,
  });
  return rows.map(toAdminView);
}

export async function getCuratedMcpServerForAdmin(
  identifier: CatalogIdentifier,
): Promise<AdminCuratedMcpServerView> {
  const row = await prisma.curatedMcpServer.findUnique({
    where: identifier,
    select: ADMIN_CATALOG_SELECT,
  });
  if (!row) {
    throw new CatalogAdminServiceError(404, 'Curated MCP server not found');
  }
  return toAdminView(row);
}

export async function createCuratedMcpServer(
  input: CreateCuratedMcpServerBody,
  adminId: number,
): Promise<AdminCuratedMcpServerView> {
  const existing = await prisma.curatedMcpServer.findUnique({
    where: { key: input.key },
    select: { key: true },
  });
  if (existing) {
    throw new CatalogAdminServiceError(
      409,
      `Curated MCP server "${input.key}" already exists`,
    );
  }

  const {
    oauthHints,
    providerConnector,
    requiredConfigFields,
    urlOptions,
    brands,
    ...fields
  } = input;
  const resolvedBrands = await resolveBrandLinks(brands);
  let row: AdminCatalogRow;
  try {
    row = await prisma.curatedMcpServer.create({
      data: {
        ...fields,
        transport: input.transport ?? 'HTTP',
        availability: input.availability ?? 'ALL',
        oauthHints: jsonInput(oauthHints),
        providerConnector: jsonInput(providerConnector),
        requiredConfigFields: jsonInput(requiredConfigFields),
        urlOptions: jsonInput(urlOptions),
        ...(resolvedBrands !== undefined
          ? { brands: { create: brandCreates(resolvedBrands) } }
          : {}),
        categories: input.categories ?? [],
        popular: input.popular ?? false,
        recommended: input.recommended ?? false,
        active: input.active ?? true,
        sortOrder: input.sortOrder ?? 0,
      },
      select: ADMIN_CATALOG_SELECT,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new CatalogAdminServiceError(
        409,
        `Curated MCP server "${input.key}" already exists`,
      );
    }
    throw error;
  }
  invalidateDesktopOnlyCuratedMcpKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin created curated MCP server', {
    adminId,
    key: row.key,
  });
  return toAdminView(row);
}

export async function updateCuratedMcpServer(
  identifier: CatalogIdentifier,
  patch: UpdateCuratedMcpServerBody,
  adminId: number,
): Promise<AdminCuratedMcpServerView> {
  await requireServer(identifier);
  const {
    oauthHints,
    providerConnector,
    requiredConfigFields,
    urlOptions,
    brands,
    ...fields
  } = patch;
  const resolvedBrands = await resolveBrandLinks(brands);
  const data: Prisma.CuratedMcpServerUpdateInput = { ...fields };
  if (oauthHints !== undefined) {
    data.oauthHints = jsonInput(oauthHints);
  }
  if (providerConnector !== undefined) {
    data.providerConnector = jsonInput(providerConnector);
  }
  if (requiredConfigFields !== undefined) {
    data.requiredConfigFields = jsonInput(requiredConfigFields);
  }
  if (urlOptions !== undefined) {
    data.urlOptions = jsonInput(urlOptions);
  }
  if (resolvedBrands !== undefined) {
    data.brands = {
      deleteMany: {},
      create: brandCreates(resolvedBrands),
    };
  }
  let row: AdminCatalogRow;
  try {
    row = await prisma.curatedMcpServer.update({
      where: identifier,
      data,
      select: ADMIN_CATALOG_SELECT,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new CatalogAdminServiceError(
        409,
        'A curated MCP server with this identity already exists',
      );
    }
    throw error;
  }
  // This pod stops proxying a newly desktop-only server at once; the others
  // follow within the key set's lifetime.
  invalidateDesktopOnlyCuratedMcpKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin updated curated MCP server', { adminId, ...identifier });
  return toAdminView(row);
}

export async function softDeleteCuratedMcpServer(
  identifier: CatalogIdentifier,
  adminId: number,
): Promise<AdminCuratedMcpServerView> {
  await requireServer(identifier);
  const row = await prisma.curatedMcpServer.update({
    where: identifier,
    data: {
      active: false,
      brands: { updateMany: { where: {}, data: { active: false } } },
    },
    select: ADMIN_CATALOG_SELECT,
  });
  // This pod stops proxying the deactivated server at once (REG-3042).
  invalidateDesktopOnlyCuratedMcpKeys();
  invalidateCuratedCapabilityCatalog();
  logger.info('Admin deactivated curated MCP server', {
    adminId,
    ...identifier,
  });
  return toAdminView(row);
}
