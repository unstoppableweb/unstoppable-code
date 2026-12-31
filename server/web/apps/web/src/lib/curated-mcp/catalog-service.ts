import {
  curatedMcpDesktopOnly,
  isCuratedMcpOAuthHints,
  isCuratedMcpProviderConnector,
  isCuratedMcpRequiredConfigField,
  isCuratedMcpUrlOption,
  type CuratedMcpAvailability,
  type CuratedMcpConnectionFields,
  type CuratedMcpOAuthHints,
  type CuratedMcpRequiredConfigField,
  type CuratedMcpServerEntry,
  type CuratedMcpUrlOption,
} from '@canopy/protocol/mcp-catalog';
import { prisma } from '@/lib/prisma';
import {
  catalogMcpCompatibilityEvidence,
  refreshCatalogHarnessCompatibility,
} from '@/lib/capabilities/catalog-harness-compatibility';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';
import type { Prisma } from '../../../generated/client';

const CATALOG_SELECT = {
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
  sortOrder: true,
  updatedAt: true,
} satisfies Prisma.CuratedMcpServerSelect;

type CatalogRow = Prisma.CuratedMcpServerGetPayload<{
  select: typeof CATALOG_SELECT;
}>;

const CONNECTION_FIELDS_SELECT = {
  key: true,
  oauthHints: true,
  providerConnector: true,
  availability: true,
  requiredConfigFields: true,
  urlOptions: true,
} satisfies Prisma.CuratedMcpServerSelect;

type ConnectionFieldsRow = Prisma.CuratedMcpServerGetPayload<{
  select: typeof CONNECTION_FIELDS_SELECT;
}>;

function normalizeOAuthHints(
  value: Prisma.JsonValue,
): CuratedMcpOAuthHints | undefined {
  if (!isCuratedMcpOAuthHints(value)) return undefined;
  const normalized: CuratedMcpOAuthHints = {
    ...(value.authorizationUrl !== undefined
      ? { authorizationUrl: value.authorizationUrl }
      : {}),
    ...(value.tokenUrl !== undefined ? { tokenUrl: value.tokenUrl } : {}),
    ...(value.scopes !== undefined ? { scopes: value.scopes } : {}),
    ...(value.audience !== undefined ? { audience: value.audience } : {}),
    ...(value.usePkce !== undefined ? { usePkce: value.usePkce } : {}),
    ...(value.clientId !== undefined ? { clientId: value.clientId } : {}),
    ...(value.callbackPort !== undefined
      ? { callbackPort: value.callbackPort }
      : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeRequiredConfigFields(
  value: Prisma.JsonValue,
): CuratedMcpRequiredConfigField[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const normalized: CuratedMcpRequiredConfigField[] = [];
  for (const field of value) {
    if (!isCuratedMcpRequiredConfigField(field)) return undefined;
    normalized.push({
      kind: field.kind,
      ...(field.sourceUrl !== undefined ? { sourceUrl: field.sourceUrl } : {}),
    });
  }
  return normalized;
}

function normalizeUrlOptions(
  value: Prisma.JsonValue,
): CuratedMcpUrlOption[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const normalized: CuratedMcpUrlOption[] = [];
  for (const option of value) {
    if (!isCuratedMcpUrlOption(option)) return undefined;
    normalized.push({
      url: option.url,
      label: option.label,
      ...(option.description !== undefined
        ? { description: option.description }
        : {}),
    });
  }
  return normalized;
}

function connectionFields(
  row: Omit<ConnectionFieldsRow, 'key'>,
): Pick<
  CuratedMcpServerEntry,
  | 'oauthHints'
  | 'providerConnector'
  | 'availability'
  | 'requiredConfigFields'
  | 'urlOptions'
> {
  const oauthHints = normalizeOAuthHints(row.oauthHints);
  const connector = row.providerConnector;
  const providerConnector = isCuratedMcpProviderConnector(connector)
    ? {
        providers: [...connector.providers],
        ...(connector.claudeConnectorName !== undefined
          ? { claudeConnectorName: connector.claudeConnectorName }
          : {}),
        ...(connector.codexConnectorId !== undefined
          ? { codexConnectorId: connector.codexConnectorId }
          : {}),
      }
    : undefined;
  const requiredConfigFields = normalizeRequiredConfigFields(
    row.requiredConfigFields,
  );
  const urlOptions = normalizeUrlOptions(row.urlOptions);
  const availability: CuratedMcpAvailability | undefined =
    row.availability === 'DESKTOP' ? 'desktop' : undefined;
  return {
    ...(oauthHints !== undefined ? { oauthHints } : {}),
    ...(providerConnector !== undefined ? { providerConnector } : {}),
    ...(availability !== undefined ? { availability } : {}),
    ...(requiredConfigFields !== undefined ? { requiredConfigFields } : {}),
    ...(urlOptions !== undefined ? { urlOptions } : {}),
  };
}

function toCatalogEntry(
  row: CatalogRow,
  harnessCompatibility: HarnessCompatibility | undefined,
  platformOAuth: boolean,
): CuratedMcpServerEntry {
  return {
    ...(harnessCompatibility === undefined ? {} : { harnessCompatibility }),
    key: row.key,
    name: row.name,
    shortDescription: row.shortDescription,
    ...(row.tryNowPrompt != null ? { tryNowPrompt: row.tryNowPrompt } : {}),
    ...(row.longDescription !== null
      ? { longDescription: row.longDescription }
      : {}),
    ...(row.logoUrl !== null ? { logoUrl: row.logoUrl } : {}),
    url: row.url,
    transport: 'http',
    ...connectionFields(row),
    ...(platformOAuth ? { platformOAuth: true } : {}),
    ...(row.setupInstructions !== null
      ? { setupInstructions: row.setupInstructions }
      : {}),
    ...(row.authorName !== null ? { authorName: row.authorName } : {}),
    ...(row.authorUrl !== null ? { authorUrl: row.authorUrl } : {}),
    ...(row.docsUrl !== null ? { docsUrl: row.docsUrl } : {}),
    ...(row.supportUrl !== null ? { supportUrl: row.supportUrl } : {}),
    ...(row.privacyPolicyUrl !== null
      ? { privacyPolicyUrl: row.privacyPolicyUrl }
      : {}),
    categories: row.categories,
    popular: row.popular,
    ...(row.recommended ? { recommended: true } : {}),
    sortOrder: row.sortOrder,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function curatedMcpServerBrandWhere(
  brandExternalId: string,
): Prisma.CuratedMcpServerWhereInput {
  const brand = { brand: { is: { key: brandExternalId } } };
  return {
    brands: { some: brand },
    OR: [
      { brands: { some: { ...brand, active: true } } },
      { active: true, brands: { some: { ...brand, active: null } } },
    ],
  };
}

function curatedMcpServerAnyBrandWhere(): Prisma.CuratedMcpServerWhereInput {
  return {
    OR: [
      { brands: { some: { active: true } } },
      { active: true, brands: { some: { active: null } } },
    ],
  };
}

type CatalogReadClient = Pick<Prisma.TransactionClient, 'curatedMcpServer'>;

export async function listActiveCuratedServers(
  brandExternalId: string,
  options: { popularOnly?: boolean } = {},
): Promise<CuratedMcpServerEntry[]> {
  const rows = await prisma.curatedMcpServer.findMany({
    where: {
      ...curatedMcpServerBrandWhere(brandExternalId),
      ...(options.popularOnly ? { popular: true } : {}),
    },
    orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    select: CATALOG_SELECT,
  });
  if (rows.length === 0) return [];
  const platformClients = await prisma.mcpPlatformOAuthClient.findMany({
    where: {
      active: true,
      serverKeys: { hasSome: rows.map(({ key }) => key) },
    },
    select: { serverKeys: true },
  });
  const platformServerKeys = new Set(
    platformClients.flatMap(({ serverKeys }) => serverKeys),
  );
  const compatibility = new Map(
    rows.map((row) => [
      row.key,
      refreshCatalogHarnessCompatibility(
        `curated-mcp:${brandExternalId}:${row.key}`,
        row.updatedAt.toISOString(),
        catalogMcpCompatibilityEvidence(row),
      ),
    ]),
  );
  return rows.map((row) =>
    toCatalogEntry(
      row,
      compatibility.get(row.key),
      platformServerKeys.has(row.key),
    ),
  );
}

export async function getCuratedMcpConnectionFields(
  key: string,
): Promise<CuratedMcpConnectionFields | null> {
  const row = await prisma.curatedMcpServer.findUnique({
    where: { key },
    select: CONNECTION_FIELDS_SELECT,
  });
  return row ? connectionFields(row) : null;
}

export async function getCuratedMcpConnectionFieldsByKey(
  keys: readonly string[],
): Promise<Map<string, CuratedMcpConnectionFields>> {
  const rows = await prisma.curatedMcpServer.findMany({
    where: { key: { in: [...keys] } },
    select: CONNECTION_FIELDS_SELECT,
  });
  return new Map(
    rows.map((row): [string, CuratedMcpConnectionFields] => [
      row.key,
      connectionFields(row),
    ]),
  );
}

export async function listBrandCuratedMcpConnectionFields(
  brandExternalId: string,
  client: CatalogReadClient = prisma,
): Promise<
  Array<
    CuratedMcpConnectionFields & {
      key: string;
      name: string;
      logoUrl: string | null;
    }
  >
> {
  const rows = await client.curatedMcpServer.findMany({
    where: curatedMcpServerBrandWhere(brandExternalId),
    select: { ...CONNECTION_FIELDS_SELECT, name: true, logoUrl: true },
  });
  return rows.map(({ key, name, logoUrl, ...row }) => ({
    key,
    name,
    logoUrl,
    ...connectionFields(row),
  }));
}

export async function getBrandCuratedMcpConnectionFieldsByKey(
  brandExternalId: string,
  keys: readonly string[],
  client: CatalogReadClient = prisma,
): Promise<Map<string, CuratedMcpConnectionFields>> {
  const rows = await client.curatedMcpServer.findMany({
    where: {
      ...curatedMcpServerBrandWhere(brandExternalId),
      key: { in: [...keys] },
    },
    select: CONNECTION_FIELDS_SELECT,
  });
  return new Map(
    rows.map((row): [string, CuratedMcpConnectionFields] => [
      row.key,
      connectionFields(row),
    ]),
  );
}

export const DESKTOP_ONLY_CURATED_KEYS_TTL_MS = 30_000;

const CLOUD_AVAILABILITY_SELECT = {
  ...CONNECTION_FIELDS_SELECT,
  active: true,
  brands: { select: { active: true, brand: { select: { key: true } } } },
} satisfies Prisma.CuratedMcpServerSelect;

type CloudAvailabilityRow = Prisma.CuratedMcpServerGetPayload<{
  select: typeof CLOUD_AVAILABILITY_SELECT;
}>;

interface CuratedMcpCloudServer {
  readonly key: string;
  readonly active: boolean;
  readonly desktopOnly: boolean;
  readonly brands: ReadonlyArray<{
    readonly key: string;
    readonly active: boolean | null;
  }>;
}

interface CuratedMcpCloudAvailability {
  readonly desktopOnly: ReadonlySet<string>;
  readonly servers: readonly CuratedMcpCloudServer[];
}

let cloudAvailabilityCache: CloudAvailabilityEntry | null = null;

function toCloudServer(
  row: Partial<CloudAvailabilityRow> & ConnectionFieldsRow,
): CuratedMcpCloudServer {
  return {
    key: row.key,
    active: row.active ?? false,
    desktopOnly: curatedMcpDesktopOnly(connectionFields(row)),
    brands: (row.brands ?? []).map((link) => ({
      key: link.brand.key,
      active: link.active,
    })),
  };
}

async function readCuratedMcpCloudAvailability(): Promise<CuratedMcpCloudAvailability> {
  const rows: Array<Partial<CloudAvailabilityRow> & ConnectionFieldsRow> =
    await prisma.curatedMcpServer.findMany({
      select: CLOUD_AVAILABILITY_SELECT,
    });
  const servers = rows.map(toCloudServer);
  return {
    desktopOnly: new Set(
      servers
        .filter((server) => server.desktopOnly)
        .map((server) => server.key),
    ),
    servers,
  };
}

interface CloudAvailabilityEntry {
  readonly expiresAt: number;
  readonly availability: Promise<CuratedMcpCloudAvailability>;
}

function curatedMcpCloudAvailability(
  now: number,
): Promise<CuratedMcpCloudAvailability> {
  return cloudAvailabilityEntry(now).availability;
}

function cloudAvailabilityEntry(now: number): CloudAvailabilityEntry {
  return cloudAvailabilityCache && cloudAvailabilityCache.expiresAt > now
    ? cloudAvailabilityCache
    : readCloudAvailabilityIntoCache(now);
}

function readCloudAvailabilityIntoCache(now: number): CloudAvailabilityEntry {
  const availability = readCuratedMcpCloudAvailability();
  const entry = {
    expiresAt: now + DESKTOP_ONLY_CURATED_KEYS_TTL_MS,
    availability,
  };
  cloudAvailabilityCache = entry;
  availability.catch((): void => {
    if (cloudAvailabilityCache === entry) cloudAvailabilityCache = null;
  });
  return entry;
}

export async function listDesktopOnlyCuratedMcpKeys(
  now: number = Date.now(),
): Promise<ReadonlySet<string>> {
  return (await curatedMcpCloudAvailability(now)).desktopOnly;
}

export async function listCloudUsableCuratedMcpKeys(
  brandExternalId: string | null,
  now: number = Date.now(),
): Promise<ReadonlySet<string>> {
  return cloudUsableKeys(
    await curatedMcpCloudAvailability(now),
    brandExternalId,
  );
}

function cloudUsableKeys(
  { servers }: CuratedMcpCloudAvailability,
  brandExternalId: string | null,
): ReadonlySet<string> {
  return new Set(
    servers
      .filter((server) => cloudStanding(server, brandExternalId) === 'usable')
      .map((server) => server.key),
  );
}

export type CuratedMcpCloudStanding =
  | 'missing'
  | 'unlisted'
  | 'desktop_only'
  | 'usable';

function cloudStanding(
  server: CuratedMcpCloudServer | undefined,
  brandExternalId: string | null,
): CuratedMcpCloudStanding {
  if (server === undefined) return 'missing';
  const listed = server.brands.some(
    (link) =>
      (brandExternalId === null || link.key === brandExternalId) &&
      (link.active === true || (link.active === null && server.active)),
  );
  if (!listed) return 'unlisted';
  return server.desktopOnly ? 'desktop_only' : 'usable';
}

function standingsOf(
  servers: readonly CuratedMcpCloudServer[],
  brandExternalId: string | null,
  keys: readonly string[],
): Map<string, CuratedMcpCloudStanding> {
  const byKey = new Map(servers.map((server) => [server.key, server]));
  return new Map(
    keys.map((key) => [key, cloudStanding(byKey.get(key), brandExternalId)]),
  );
}

export async function curatedMcpCloudStandings(
  brandExternalId: string | null,
  keys: readonly string[],
  trusted: (key: string, cached: CuratedMcpCloudStanding) => boolean,
  now: number = Date.now(),
): Promise<ReadonlyMap<string, CuratedMcpCloudStanding>> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return new Map();
  const entry = cloudAvailabilityEntry(now);
  const cached = standingsOf(
    (await entry.availability).servers,
    brandExternalId,
    unique,
  );
  const doubted = [...cached]
    .filter(([key, standing]) => !trusted(key, standing))
    .map(([key]) => key);
  if (doubted.length === 0) return cached;
  const rows: Array<Partial<CloudAvailabilityRow> & ConnectionFieldsRow> =
    await prisma.curatedMcpServer.findMany({
      where: { key: { in: doubted } },
      select: CLOUD_AVAILABILITY_SELECT,
    });
  const fresh = standingsOf(rows.map(toCloudServer), brandExternalId, doubted);
  const stale = [...fresh].some(
    ([key, standing]) => cached.get(key) !== standing,
  );
  if (stale && cloudAvailabilityCache === entry)
    readCloudAvailabilityIntoCache(now);
  return new Map([...cached, ...fresh]);
}

export async function missingCloudUsableCuratedMcpKeys(
  brandExternalId: string | null,
  keys: readonly string[],
  now: number = Date.now(),
): Promise<ReadonlySet<string>> {
  if (keys.length === 0) return new Set();
  const entry = cloudAvailabilityEntry(now);
  const usable = cloudUsableKeys(await entry.availability, brandExternalId);
  const misses = [...new Set(keys.filter((key) => !usable.has(key)))];
  if (misses.length === 0) return new Set();
  const rows = await prisma.curatedMcpServer.findMany({
    where: {
      ...(brandExternalId === null
        ? curatedMcpServerAnyBrandWhere()
        : curatedMcpServerBrandWhere(brandExternalId)),
      key: { in: misses },
    },
    select: CONNECTION_FIELDS_SELECT,
  });
  const found = new Set(
    rows
      .filter((row) => !curatedMcpDesktopOnly(connectionFields(row)))
      .map((row) => row.key),
  );
  if (found.size > 0 && cloudAvailabilityCache === entry)
    readCloudAvailabilityIntoCache(now);
  return new Set(misses.filter((key) => !found.has(key)));
}

export function invalidateDesktopOnlyCuratedMcpKeys(): void {
  cloudAvailabilityCache = null;
}
