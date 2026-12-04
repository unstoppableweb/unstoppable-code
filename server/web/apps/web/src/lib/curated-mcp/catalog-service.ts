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

/**
 * The connection-relevant fields exactly as the catalog wire carries them, so
 * a check on a stored row answers what a catalog entry would.
 */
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
  // Validated rather than passed through: the desktop guard rejects a
  // malformed connector, and an entry that fails validation there takes the
  // whole catalog down with it. Emitting nothing is the safer degradation.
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
  // Absent means everywhere, the only reading older clients have.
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

/** List active curated servers for one resolved brand. */
/**
 * A server is in one brand's catalog when it is linked to that brand and the
 * link is explicitly active, or the link inherits an active base server.
 */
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

/**
 * {@link curatedMcpServerBrandWhere} for a caller the request host does not
 * name: a server any brand still lists by that rule.
 */
function curatedMcpServerAnyBrandWhere(): Prisma.CuratedMcpServerWhereInput {
  return {
    OR: [
      { brands: { some: { active: true } } },
      { active: true, brands: { some: { active: null } } },
    ],
  };
}

/** The catalog table a read needs, on the root client or a transaction. */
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

/**
 * The connection-relevant fields of one curated server, active or not, for a
 * write that must not revive a connection the catalog no longer lets the
 * cloud use (REG-3035). Read fresh: these paths are rare. Null when the key
 * names no curated server.
 */
export async function getCuratedMcpConnectionFields(
  key: string,
): Promise<CuratedMcpConnectionFields | null> {
  const row = await prisma.curatedMcpServer.findUnique({
    where: { key },
    select: CONNECTION_FIELDS_SELECT,
  });
  return row ? connectionFields(row) : null;
}

/**
 * {@link getCuratedMcpConnectionFields} for several keys in one read, by key.
 * A key that names no curated server is absent from the map.
 */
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

/** Display and eligibility fields for the servers one brand lists. */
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

/**
 * The connection-relevant fields of each of `keys` that `brandExternalId`'s
 * catalog lists ({@link curatedMcpServerBrandWhere}), read in one statement
 * so a server's brand standing and its connection fields come from the same
 * catalog state. A key the brand doesn't list is absent. `client` lets a
 * caller inside a transaction read on that transaction's connection.
 */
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

/**
 * How long one process trusts its cached view of which curated servers the
 * cloud may use. Bounds how long a newly marked, deactivated or delisted
 * server stays reachable through the cloud proxy on a pod that did not take
 * the catalog write.
 */
export const DESKTOP_ONLY_CURATED_KEYS_TTL_MS = 30_000;

const CLOUD_AVAILABILITY_SELECT = {
  ...CONNECTION_FIELDS_SELECT,
  active: true,
  brands: { select: { active: true, brand: { select: { key: true } } } },
} satisfies Prisma.CuratedMcpServerSelect;

type CloudAvailabilityRow = Prisma.CuratedMcpServerGetPayload<{
  select: typeof CLOUD_AVAILABILITY_SELECT;
}>;

/** One curated server as the cloud proxy and token refresh weigh it. */
interface CuratedMcpCloudServer {
  readonly key: string;
  readonly active: boolean;
  readonly desktopOnly: boolean;
  readonly brands: ReadonlyArray<{
    readonly key: string;
    readonly active: boolean | null;
  }>;
}

/** Each curated server as the cloud proxy and token refresh weigh it. */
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

/**
 * The catalog is small, so one process reads it whole at most once per
 * {@link DESKTOP_ONLY_CURATED_KEYS_TTL_MS}; a failed read is not cached.
 */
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

/**
 * Keys of every curated server only the desktop can connect
 * (`curatedMcpDesktopOnly`), for token refresh to skip (REG-3035).
 * Availability is set on the server, not per brand.
 */
export async function listDesktopOnlyCuratedMcpKeys(
  now: number = Date.now(),
): Promise<ReadonlySet<string>> {
  return (await curatedMcpCloudAvailability(now)).desktopOnly;
}

/**
 * Keys of the curated servers a cloud chat may still reach through the MCP
 * proxy (REG-3042): in the catalog of `brandExternalId` by the same rule
 * {@link curatedMcpServerBrandWhere} applies, and not desktop only. A
 * connection outlives its server's catalog entry, so the proxy refuses a
 * deleted, deactivated or delisted server the way it refuses a desktop-only
 * one, even for a bundle built while it was listed. Without a brand (a caller
 * the request host does not name), a server any brand still lists counts.
 */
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

/**
 * Where one curated server stands for a cloud chat of one brand (any brand
 * when null), in the order the bundle producer weighs it (REG-3042): no row
 * at all, out of the brand's catalog by {@link curatedMcpServerBrandWhere},
 * desktop only, or usable.
 */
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

/**
 * The standing of each of `keys` for `brandExternalId`, for the recovery
 * markers of curated servers a bundle skipped (REG-3042). A key whose cached
 * standing `trusted` accepts is answered with no read; the cache can be behind
 * a catalog write another process took, so every other key is read fresh, in
 * one read, and the fresh standing decides. When it contradicts the cache,
 * the cache is refreshed. Read failures propagate.
 */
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
  // Concurrent turns that disagreed with the same entry refresh it once.
  if (stale && cloudAvailabilityCache === entry)
    readCloudAvailabilityIntoCache(now);
  return new Map([...cached, ...fresh]);
}

/**
 * Which of `keys` the cloud may no longer use for `brandExternalId` (any
 * brand when null), for the pre-turn check and the MCP proxy (REG-3042). A key the cached availability has counts as
 * usable with no read. The cache can be behind a catalog write another
 * process took, so a key it misses is confirmed in one read by the rule the
 * producer applies (in the brand's catalog, {@link curatedMcpServerBrandWhere},
 * and not desktop only) before it counts as missing; when that read finds
 * one, the cache is refreshed. Read failures propagate.
 */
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
  // Concurrent turns that missed against the same entry refresh it once.
  if (found.size > 0 && cloudAvailabilityCache === entry)
    readCloudAvailabilityIntoCache(now);
  return new Set(misses.filter((key) => !found.has(key)));
}

/** Drop this process's cached cloud availability after a catalog write. */
export function invalidateDesktopOnlyCuratedMcpKeys(): void {
  cloudAvailabilityCache = null;
}
