import { createHash } from 'node:crypto';
import {
  LEDGER_LIMITS,
  LedgerEntrySchema,
  LedgerV1EntrySchema,
  toLedgerEntrySearchItem,
  type LedgerEntry,
  type LedgerV1Entry,
  type LedgerAttributionKind,
} from '@canopy/protocol/canopy-core';
import {
  LedgerMirrorSearchRequestSchema,
  LedgerMirrorSearchRequestV2Schema,
  toLedgerCanonicalJson,
  type LedgerMirrorActorLabel,
  type LedgerMirrorEntry,
  type LedgerMirrorEntryV2,
  type LedgerMirrorReadVersion,
  type LedgerMirrorSearchRequest,
  type LedgerMirrorSearchRequestV2,
  type LedgerMirrorSearchResponse,
  type LedgerMirrorSearchResponseV2,
  type LedgerMirrorSource,
} from '@canopy/protocol/ledger-sync';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import type {
  LedgerGlobalOwnerKind as DbLedgerGlobalOwnerKind,
  LedgerScopeKind as DbLedgerScopeKind,
  LedgerScopeState as DbLedgerScopeState,
} from '../../../generated/client';
import {
  readableGlobalOrganizations,
  readableOrganizationAudiences,
  type LedgerReadableAudience,
  type LedgerReadableGlobalOrganization,
} from './audience';
import {
  decodeLedgerCursor,
  encodeLedgerCursor,
  type LedgerMirrorCursor,
} from './cursor';
import { invalidLedgerRequest, ledgerCursorExpired } from './errors';
import { pinnedGlobalOwner, visibleOrganizationNames } from './global-owner';
import { DB_ATTRIBUTION_KIND, WIRE_ACTOR_KIND, WIRE_SCOPE_KIND } from './kinds';
import { ownDeviceSource, teammateSource } from './source';

export interface LedgerMirrorSearchOptions {
  readonly organizationIds?: readonly number[];
  readonly readVersion?: LedgerMirrorReadVersion;
  readonly includeOwnScopes?: boolean;
  readonly operations?: boolean;
  readonly ledgerId?: string;
  readonly selfActorId?: string;
  readonly authorIn?: readonly string[];
}

type Reader = Pick<CurrentCanopyApiUser, 'id'>;

interface SearchRow {
  readonly entryId: string;
  readonly ledgerId: string;
  readonly scopeKind: DbLedgerScopeKind;
  readonly scopeState: DbLedgerScopeState;
  readonly ownerUserId: number;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly organizationId: number | null;
  readonly globalOwnerKind: DbLedgerGlobalOwnerKind | null;
  readonly globalOwnerOrganizationId: string | null;
  readonly entryJson: Prisma.JsonValue;
  readonly sortAt: Date;
}

type RawSearchRow = { readonly snapshot: string } & {
  readonly [Key in keyof SearchRow]: SearchRow[Key] | null;
};

interface SearchPage {
  readonly rows: SearchRow[];
  readonly snapshot: string;
}

const EMPTY_SNAPSHOT = '0:0';

function toSearchRow(raw: RawSearchRow): SearchRow | null {
  const {
    entryId,
    ledgerId,
    scopeKind,
    scopeState,
    ownerUserId,
    deviceId,
    deviceLabel,
    sortAt,
  } = raw;
  if (
    entryId === null ||
    ledgerId === null ||
    scopeKind === null ||
    scopeState === null ||
    ownerUserId === null ||
    deviceId === null ||
    deviceLabel === null ||
    sortAt === null
  ) {
    return null;
  }
  return {
    entryId,
    ledgerId,
    scopeKind,
    scopeState,
    ownerUserId,
    deviceId,
    deviceLabel,
    organizationId: raw.organizationId,
    globalOwnerKind: raw.globalOwnerKind,
    globalOwnerOrganizationId: raw.globalOwnerOrganizationId,
    entryJson: raw.entryJson,
    sortAt,
  };
}

function queryWords(query: string | undefined): string[] | null {
  if (query === undefined) return null;
  return [
    ...new Set(
      query.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)),
    ),
  ];
}

function timeBound(value: string | undefined): Date | null {
  return value === undefined ? null : new Date(value);
}

function sortedUnique<Value extends string>(
  values: readonly Value[] | undefined,
): Value[] | null {
  return values === undefined ? null : [...new Set(values)].sort();
}

interface NormalizedSearch {
  readonly audience: 'mine' | 'teammates';
  readonly operations: boolean;
  readonly readVersion: LedgerMirrorReadVersion;
  readonly includeOwnScopes: boolean;
  readonly deviceId: string | null;
  readonly ledgerId: string | null;
  readonly selfActorId: string | null;
  readonly authorIn: string[] | null;
  readonly includeArchived: boolean;
  readonly words: string[] | null;
  readonly entryIds: string[] | null;
  readonly owner: LedgerMirrorSearchRequest['owner'] | null;
  readonly author: LedgerMirrorSearchRequest['author'] | null;
  readonly types: string[] | null;
  readonly parentEntryId: string | null | undefined;
  readonly rootEntryId: string | null;
  readonly statuses: string[] | null;
  readonly attribution: LedgerAttributionKind[] | null;
  readonly createdAfter: Date | null;
  readonly createdBefore: Date | null;
  readonly updatedAfter: Date | null;
  readonly updatedBefore: Date | null;
  readonly pipelineExecutionId: string | null;
  readonly sort: 'created_desc' | 'updated_desc';
  readonly limit: number;
}

function normalize(
  request: LedgerMirrorSearchRequest | LedgerMirrorSearchRequestV2,
  options: LedgerMirrorSearchOptions,
): NormalizedSearch {
  const operations = options.operations ?? false;
  const parsed = operations
    ? LedgerMirrorSearchRequestV2Schema.safeParse(request)
    : LedgerMirrorSearchRequestSchema.safeParse(request);
  if (!parsed.success) {
    throw invalidLedgerRequest('The request does not match the contract.');
  }
  const validated = parsed.data;
  const audience = validated.audience ?? 'mine';
  if (
    audience === 'teammates' &&
    (validated.deviceId !== undefined || options.ledgerId !== undefined)
  ) {
    throw invalidLedgerRequest('The device filter applies to your entries.');
  }
  const parentEntryId =
    operations && 'parentEntryId' in validated
      ? validated.parentEntryId
      : undefined;
  const rootEntryId =
    operations && 'rootEntryId' in validated
      ? (validated.rootEntryId ?? null)
      : null;
  const search: NormalizedSearch = {
    operations,
    audience,
    readVersion: options.readVersion ?? 1,
    includeOwnScopes:
      audience === 'teammates' && options.includeOwnScopes === true,
    deviceId: validated.deviceId ?? null,
    ledgerId: options.ledgerId ?? null,
    selfActorId: options.selfActorId ?? null,
    authorIn: sortedUnique(
      options.authorIn === undefined ? undefined : [...options.authorIn],
    ),
    includeArchived: validated.includeArchived ?? false,
    words: queryWords(validated.query),
    entryIds: sortedUnique(validated.entryIds),
    owner: validated.owner ?? null,
    author: validated.author ?? null,
    types: sortedUnique(validated.types),
    parentEntryId,
    rootEntryId,
    statuses: sortedUnique(validated.statuses),
    attribution: sortedUnique(validated.attribution),
    createdAfter: timeBound(validated.createdAfter),
    createdBefore: timeBound(validated.createdBefore),
    updatedAfter: timeBound(validated.updatedAfter),
    updatedBefore: timeBound(validated.updatedBefore),
    pipelineExecutionId: validated.pipelineExecutionId ?? null,
    sort: validated.sort ?? 'created_desc',
    limit: validated.limit ?? LEDGER_LIMITS.searchPageDefault,
  };
  for (const [after, before] of [
    [search.createdAfter, search.createdBefore],
    [search.updatedAfter, search.updatedBefore],
  ] as const) {
    if (after !== null && before !== null && after >= before) {
      throw invalidLedgerRequest('A time range must start before it ends.');
    }
  }
  return search;
}

function filterHash(search: NormalizedSearch): string {
  return createHash('sha256')
    .update(
      toLedgerCanonicalJson({
        audience: search.audience,
        operations: search.operations,
        readVersion: search.readVersion === 1 ? undefined : search.readVersion,
        includeOwnScopes: search.includeOwnScopes ? true : undefined,
        deviceId: search.deviceId,
        ...(search.ledgerId === null ? {} : { ledgerId: search.ledgerId }),
        ...(search.selfActorId === null
          ? {}
          : { selfActorId: search.selfActorId }),
        ...(search.authorIn === null ? {} : { authorIn: search.authorIn }),
        includeArchived: search.includeArchived,
        words: search.words,
        entryIds: search.entryIds,
        owner: search.owner,
        author: search.author,
        types: search.types,
        parentEntryId: {
          present: search.parentEntryId !== undefined,
          value: search.parentEntryId ?? null,
        },
        rootEntryId: search.rootEntryId,
        statuses: search.statuses,
        attribution: search.attribution,
        createdAfter: search.createdAfter?.toISOString() ?? null,
        createdBefore: search.createdBefore?.toISOString() ?? null,
        updatedAfter: search.updatedAfter?.toISOString() ?? null,
        updatedBefore: search.updatedBefore?.toISOString() ?? null,
        ...(search.pipelineExecutionId === null
          ? {}
          : { pipelineExecutionId: search.pipelineExecutionId }),
        sort: search.sort,
      }),
      'utf8',
    )
    .digest('hex');
}

function actorFilter(
  filter: NormalizedSearch['owner'],
  actorAlias: Prisma.Sql,
  reader: Reader,
  selfActorId: string | null,
): Prisma.Sql | null {
  if (filter === null || filter === undefined) return null;
  if (filter === 'self' && selfActorId !== null) {
    return Prisma.sql`${actorAlias}."external_id" = ${selfActorId}::uuid`;
  }
  if (filter === 'self') {
    return Prisma.sql`(${actorAlias}."kind" = 'USER' AND s."user_id" = ${reader.id})`;
  }
  return Prisma.sql`${actorAlias}."external_id" = ${filter.actorId}::uuid`;
}

function filterClauses(
  search: NormalizedSearch,
  reader: Reader,
  watermark: bigint,
): Prisma.Sql[] {
  const clauses: Prisma.Sql[] = [];
  if (!search.operations) {
    clauses.push(Prisma.sql`e."type"::text <> 'OPERATION'`);
  }
  if (search.words !== null && search.words.length > 0) {
    const queries = search.words.map(
      (word) =>
        Prisma.sql`(SELECT CASE WHEN count(*) = 0 THEN ''::tsquery ELSE (string_agg(chr(39) || replace(replace(l.lexeme, chr(92), chr(92) || chr(92)), chr(39), chr(39) || chr(39)) || chr(39), ' <-> ' ORDER BY d.ordinality, l.n) || ':*')::tsquery END FROM ts_debug('simple', ${word}) WITH ORDINALITY AS d CROSS JOIN LATERAL unnest(d.lexemes) WITH ORDINALITY AS l(lexeme, n) WHERE d.alias NOT IN ('asciihword', 'hword', 'numhword', 'url'))`,
    );
    clauses.push(
      Prisma.sql`e."search_vector" @@ (${Prisma.join(queries, ' && ')})`,
    );
  }
  if (search.entryIds !== null) {
    clauses.push(Prisma.sql`e."external_id" = ANY(${search.entryIds}::uuid[])`);
  }
  if (search.types !== null) {
    clauses.push(Prisma.sql`e."type"::text = ANY(${search.types}::text[])`);
  }
  if (search.parentEntryId !== undefined) {
    clauses.push(
      search.parentEntryId === null
        ? Prisma.sql`l."entry_json"->>'parentEntryId' IS NULL`
        : Prisma.sql`l."entry_json"->>'parentEntryId' = ${search.parentEntryId}`,
    );
  }
  if (search.rootEntryId !== null) {
    clauses.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "ledger_entry_roots" r
      WHERE r."scope_id" = e."scope_id"
        AND r."entry_id" = e."id"
        AND r."root_entry_external_id" = ${search.rootEntryId}::uuid
        AND r."from_version_id" <= ${watermark}
        AND (r."to_version_id" IS NULL OR r."to_version_id" > ${watermark})
    )`);
  }
  if (search.statuses !== null) {
    clauses.push(
      Prisma.sql`l."status"::text = ANY(${search.statuses}::text[])`,
    );
  }
  if (search.attribution !== null) {
    const kinds = search.attribution.map((kind) => DB_ATTRIBUTION_KIND[kind]);
    clauses.push(
      Prisma.sql`e."attribution_kind"::text = ANY(${kinds}::text[])`,
    );
  }
  const owner = actorFilter(
    search.owner,
    Prisma.sql`o`,
    reader,
    search.selfActorId,
  );
  if (owner !== null) clauses.push(owner);
  const author = actorFilter(
    search.author,
    Prisma.sql`au`,
    reader,
    search.selfActorId,
  );
  if (author !== null) clauses.push(author);
  if (search.authorIn !== null) {
    clauses.push(
      Prisma.sql`au."external_id"::text = ANY(${search.authorIn}::text[])`,
    );
  }
  if (search.createdAfter !== null) {
    clauses.push(Prisma.sql`e."entry_created_at" >= ${search.createdAfter}`);
  }
  if (search.createdBefore !== null) {
    clauses.push(Prisma.sql`e."entry_created_at" < ${search.createdBefore}`);
  }
  if (search.updatedAfter !== null) {
    clauses.push(Prisma.sql`l."entry_updated_at" >= ${search.updatedAfter}`);
  }
  if (search.updatedBefore !== null) {
    clauses.push(Prisma.sql`l."entry_updated_at" < ${search.updatedBefore}`);
  }
  if (search.pipelineExecutionId !== null) {
    clauses.push(
      Prisma.sql`l."entry_json"->'authorDetails'->>'pipelineExecutionId' = ${search.pipelineExecutionId}`,
    );
  }
  return clauses;
}

interface SearchAccess {
  readonly clause: Prisma.Sql | null;
  readonly hash: string;
}

const OWN_ACCESS_HASH = 'own';

function audienceHash(readable: readonly LedgerReadableAudience[]): string {
  return createHash('sha256')
    .update(
      toLedgerCanonicalJson(
        readable
          .map(
            (audience) =>
              `${audience.organizationId}:${audience.trackedWorkspaceId}`,
          )
          .sort(),
      ),
      'utf8',
    )
    .digest('hex');
}

function combinedAccessHash(
  search: NormalizedSearch,
  readable: readonly LedgerReadableAudience[],
  globals: readonly LedgerReadableGlobalOrganization[],
): string {
  return createHash('sha256')
    .update(
      toLedgerCanonicalJson({
        readVersion: search.readVersion,
        own: search.includeOwnScopes,
        projects: readable
          .map(
            (audience) =>
              `${audience.organizationId}:${audience.trackedWorkspaceId}`,
          )
          .sort(),
        globals: globals
          .map(
            (organization) =>
              `${organization.organizationId}:${organization.organizationExternalId}`,
          )
          .sort(),
      }),
      'utf8',
    )
    .digest('hex');
}

function allowedBy<Grant extends { readonly organizationId: number }>(
  grants: readonly Grant[],
  allowed: readonly number[] | undefined,
): Grant[] {
  return allowed === undefined
    ? [...grants]
    : grants.filter((grant) => allowed.includes(grant.organizationId));
}

async function searchAccess(
  search: NormalizedSearch,
  reader: Reader,
  now: Date,
  options: LedgerMirrorSearchOptions,
): Promise<SearchAccess> {
  const archived = search.includeArchived
    ? Prisma.empty
    : Prisma.sql` AND s."state" = 'ACTIVE'`;
  const taskScopesOnly =
    search.readVersion === 1
      ? Prisma.sql` AND s."kind" <> 'GLOBAL'`
      : Prisma.empty;
  if (search.audience === 'mine') {
    const device =
      search.deviceId === null
        ? Prisma.empty
        : Prisma.sql` AND s."writer_device_id" = ${search.deviceId}`;
    const ledger =
      search.ledgerId === null
        ? Prisma.empty
        : Prisma.sql` AND s."external_id" = ${search.ledgerId}::uuid`;
    return {
      clause: Prisma.sql`s."user_id" = ${reader.id}${device}${ledger}${archived}${taskScopesOnly}`,
      hash:
        search.readVersion === 1
          ? OWN_ACCESS_HASH
          : `${OWN_ACCESS_HASH}:v${search.readVersion}`,
    };
  }
  const organizations =
    search.readVersion === 2
      ? await readableGlobalOrganizations(reader)
      : undefined;
  const readable = allowedBy(
    organizations === undefined
      ? await readableOrganizationAudiences(reader, now)
      : await readableOrganizationAudiences(reader, now, organizations),
    options.organizationIds,
  );
  const globals =
    organizations === undefined
      ? []
      : allowedBy(organizations, options.organizationIds);
  const hash =
    search.readVersion === 1 && !search.includeOwnScopes
      ? audienceHash(readable)
      : combinedAccessHash(search, readable, globals);
  const branches: Prisma.Sql[] = [];
  if (search.includeOwnScopes) {
    branches.push(Prisma.sql`(s."user_id" = ${reader.id}${taskScopesOnly})`);
  }
  if (readable.length > 0) {
    const pairs = readable.map(
      (audience) =>
        Prisma.sql`(${audience.organizationId}, ${audience.trackedWorkspaceId})`,
    );
    branches.push(Prisma.sql`(s."user_id" <> ${reader.id}
    AND s."kind" <> 'GLOBAL'
    AND a."expires_at" > ${now}
    AND (a."organization_id", a."tracked_workspace_id") IN (${Prisma.join(pairs)})
    AND EXISTS (
      SELECT 1 FROM "organization_users" ou
      WHERE ou."organization_id" = a."organization_id"
        AND ou."user_id" = s."user_id"
    ))`);
  }
  if (globals.length > 0) {
    const owners = globals.map(
      (organization) =>
        Prisma.sql`(${organization.organizationId}, ${organization.organizationExternalId}::uuid)`,
    );
    branches.push(Prisma.sql`(s."kind" = 'GLOBAL'
    AND s."user_id" <> ${reader.id}
    AND s."global_owner_kind" = 'ORGANIZATION'
    AND ga."expires_at" > ${now}
    AND (ga."organization_id", s."global_owner_organization_id") IN (${Prisma.join(owners)})
    AND EXISTS (
      SELECT 1 FROM "organization_users" gou
      WHERE gou."organization_id" = ga."organization_id"
        AND gou."user_id" = s."user_id"
    ))`);
  }
  if (branches.length === 0) return { clause: null, hash };
  return {
    clause: Prisma.sql`(${Prisma.join(branches, ' OR ')})${archived}`,
    hash,
  };
}

async function currentWatermark(): Promise<bigint> {
  const rows = await prisma.$queryRaw<
    { watermark: bigint | null }[]
  >(Prisma.sql`
    SELECT MAX("id") AS "watermark" FROM "ledger_entry_versions"
  `);
  return rows[0]?.watermark ?? BigInt(0);
}

async function sourcesFor(
  rows: readonly SearchRow[],
  reader: Reader,
): Promise<Map<string, LedgerMirrorSource>> {
  const teammateIds = [
    ...new Set(
      rows
        .filter((row) => row.ownerUserId !== reader.id)
        .map((row) => row.ownerUserId),
    ),
  ];
  const organizationIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.ownerUserId !== reader.id && row.organizationId !== null
          ? [row.organizationId]
          : [],
      ),
    ),
  ];
  const [users, organizations] = await Promise.all([
    teammateIds.length === 0
      ? []
      : prisma.user.findMany({
          where: { id: { in: teammateIds } },
          select: { id: true, name: true },
        }),
    organizationIds.length === 0
      ? []
      : prisma.organization.findMany({
          where: { id: { in: organizationIds } },
          select: { id: true, externalId: true, name: true },
        }),
  ]);
  const teammates = new Map(users.map((user) => [user.id, user]));
  const organizationsById = new Map(
    organizations.map((organization) => [organization.id, organization]),
  );
  const sources = new Map<string, LedgerMirrorSource>();
  for (const row of rows) {
    if (row.ownerUserId === reader.id) {
      sources.set(
        row.entryId,
        ownDeviceSource({
          writerDeviceId: row.deviceId,
          deviceLabel: row.deviceLabel,
        }),
      );
      continue;
    }
    const organization =
      row.organizationId === null
        ? undefined
        : organizationsById.get(row.organizationId);
    const teammate = teammates.get(row.ownerUserId);
    if (organization === undefined || teammate === undefined) continue;
    sources.set(row.entryId, teammateSource(teammate, organization));
  }
  return sources;
}

async function actorLabels(
  entries: readonly (LedgerMirrorEntry | LedgerMirrorEntryV2)[],
): Promise<LedgerMirrorActorLabel[]> {
  const wanted = new Map<string, Set<string>>();
  for (const entry of entries) {
    const ids = wanted.get(entry.ledgerId) ?? new Set<string>();
    ids.add(entry.author.actorId);
    ids.add(entry.owner.actorId);
    wanted.set(entry.ledgerId, ids);
  }
  if (wanted.size === 0) return [];
  const actors = await prisma.ledgerActor.findMany({
    where: {
      OR: [...wanted].map(([ledgerId, actorIds]) => ({
        scope: { externalId: ledgerId },
        externalId: { in: [...actorIds] },
      })),
    },
    select: {
      externalId: true,
      kind: true,
      displayName: true,
      scope: { select: { externalId: true } },
    },
  });
  return actors.map((actor) => ({
    ledgerId: actor.scope.externalId,
    actorId: actor.externalId,
    kind: WIRE_ACTOR_KIND[actor.kind],
    displayName: actor.displayName,
  }));
}

async function readPage(
  search: NormalizedSearch,
  reader: Reader,
  access: Prisma.Sql,
  watermark: bigint,
  cursor: LedgerMirrorCursor | null,
): Promise<SearchPage> {
  const sortColumn =
    search.sort === 'created_desc'
      ? Prisma.sql`e."entry_created_at"`
      : Prisma.sql`l."entry_updated_at"`;
  const clauses = filterClauses(search, reader, watermark);
  if (cursor !== null) {
    clauses.push(
      Prisma.sql`(${sortColumn}, e."external_id") < (${new Date(cursor.at)}, ${cursor.entryId}::uuid)`,
    );
  }
  const where =
    clauses.length === 0
      ? Prisma.empty
      : Prisma.sql`WHERE ${Prisma.join(clauses, ' AND ')}`;
  const raw = await prisma.$queryRaw<RawSearchRow[]>(Prisma.sql`
    WITH visible AS (
      SELECT v."id", v."entry_id", v."revision"
      FROM "ledger_entry_versions" v
      JOIN "ledger_scopes" s ON s."id" = v."scope_id"
      LEFT JOIN "ledger_scope_audiences" a ON a."scope_id" = s."id"
      LEFT JOIN "ledger_global_scope_audiences" ga ON ga."scope_id" = s."id"
      WHERE v."id" <= ${watermark} AND ${access}
    ),
    latest AS (
      SELECT DISTINCT ON ("entry_id") "id"
      FROM visible
      ORDER BY "entry_id", "revision" DESC
    ),
    page AS (
      SELECT
        e."external_id"::text AS "entryId",
        s."external_id"::text AS "ledgerId",
        s."kind" AS "scopeKind",
        s."state" AS "scopeState",
        s."user_id" AS "ownerUserId",
        s."writer_device_id" AS "deviceId",
        s."device_label" AS "deviceLabel",
        COALESCE(a."organization_id", ga."organization_id") AS "organizationId",
        s."global_owner_kind" AS "globalOwnerKind",
        s."global_owner_organization_id"::text AS "globalOwnerOrganizationId",
        l."entry_json" AS "entryJson",
        ${sortColumn} AS "sortAt",
        ROW_NUMBER() OVER (
          ORDER BY ${sortColumn} DESC, e."external_id" DESC
        ) AS "position"
      FROM latest
      JOIN "ledger_entry_versions" l ON l."id" = latest."id"
      JOIN "ledger_entries" e ON e."id" = l."entry_id"
      JOIN "ledger_scopes" s ON s."id" = e."scope_id"
      LEFT JOIN "ledger_scope_audiences" a ON a."scope_id" = s."id"
      LEFT JOIN "ledger_global_scope_audiences" ga ON ga."scope_id" = s."id"
      JOIN "ledger_actors" o ON o."id" = l."owner_actor_id"
      JOIN "ledger_actors" au ON au."id" = e."author_actor_id"
      ${where}
      ORDER BY ${sortColumn} DESC, e."external_id" DESC
      LIMIT ${search.limit + 1}
    )
    SELECT f."snapshot", p.*
    FROM (
      SELECT COUNT(*)::text || ':' || COALESCE(SUM("id"), 0)::text AS "snapshot"
      FROM visible
    ) f
    LEFT JOIN page p ON TRUE
    ORDER BY p."position"
  `);
  return {
    rows: raw.flatMap((row): SearchRow[] => {
      const entry = toSearchRow(row);
      return entry === null ? [] : [entry];
    }),
    snapshot: raw[0]?.snapshot ?? EMPTY_SNAPSHOT,
  };
}

interface ReadableRow {
  readonly row: SearchRow;
  readonly source: LedgerMirrorSource;
  readonly globalFields: Pick<
    LedgerMirrorEntry,
    'globalOwner' | 'organizationName'
  >;
}

async function readableRows(
  rows: readonly SearchRow[],
  reader: Reader,
  readVersion: LedgerMirrorReadVersion,
): Promise<ReadableRow[]> {
  const readable = rows.filter(
    (row) => readVersion === 2 || row.scopeKind !== 'GLOBAL',
  );
  const sources = await sourcesFor(readable, reader);
  const owners = new Map(
    readable.map((row) => [
      row.entryId,
      pinnedGlobalOwner({ ...row, kind: row.scopeKind }),
    ]),
  );
  const names = await visibleOrganizationNames(
    reader.id,
    [...owners.values()].flatMap((owner) =>
      owner?.kind === 'organization' ? [owner.organizationId] : [],
    ),
  );
  return readable.flatMap((row): ReadableRow[] => {
    const source = sources.get(row.entryId);
    if (source === undefined) return [];
    const owner = owners.get(row.entryId) ?? null;
    if (row.scopeKind === 'GLOBAL' && owner === null) return [];
    const organizationName =
      owner?.kind === 'organization'
        ? names.get(owner.organizationId)
        : undefined;
    return [
      {
        row,
        source,
        globalFields: {
          ...(owner === null ? {} : { globalOwner: owner }),
          ...(organizationName === undefined ? {} : { organizationName }),
        },
      },
    ];
  });
}

async function mirrorEntriesV1(
  rows: readonly SearchRow[],
  reader: Reader,
  readVersion: LedgerMirrorReadVersion,
): Promise<LedgerMirrorEntry[]> {
  const entries: LedgerMirrorEntry[] = [];
  for (const { row, source, globalFields } of await readableRows(
    rows,
    reader,
    readVersion,
  )) {
    const entryV2: LedgerEntry = LedgerEntrySchema.parse(row.entryJson);
    if (entryV2.type === 'OPERATION') continue;
    const { parentEntryId: omittedParent, ...entryWithoutParent } = entryV2;
    void omittedParent;
    const entry: LedgerV1Entry = LedgerV1EntrySchema.parse(entryWithoutParent);
    entries.push({
      ...toLedgerEntrySearchItem(
        entry,
        source.kind === 'mine' ? 'not_on_this_device' : 'access_denied',
      ),
      ledgerId: row.ledgerId,
      scopeKind: WIRE_SCOPE_KIND[row.scopeKind],
      scopeArchived: row.scopeState === 'ARCHIVED',
      source,
      ...globalFields,
    });
  }
  return entries;
}

async function mirrorEntriesV2(
  rows: readonly SearchRow[],
  reader: Reader,
  readVersion: LedgerMirrorReadVersion,
): Promise<LedgerMirrorEntryV2[]> {
  const entries: LedgerMirrorEntryV2[] = [];
  for (const { row, source, globalFields } of await readableRows(
    rows,
    reader,
    readVersion,
  )) {
    const entry: LedgerEntry = LedgerEntrySchema.parse(row.entryJson);
    entries.push({
      ...toLedgerEntrySearchItem(
        entry,
        source.kind === 'mine' ? 'not_on_this_device' : 'access_denied',
      ),
      ledgerId: row.ledgerId,
      scopeKind: WIRE_SCOPE_KIND[row.scopeKind],
      scopeArchived: row.scopeState === 'ARCHIVED',
      source,
      ...globalFields,
    });
  }
  return entries;
}

function hasOperationType(entryJson: Prisma.JsonValue): boolean {
  if (
    typeof entryJson !== 'object' ||
    entryJson === null ||
    Array.isArray(entryJson)
  ) {
    return false;
  }
  return entryJson.type === 'OPERATION';
}

function excludeOperations(
  rows: readonly SearchRow[],
  operations: boolean,
): SearchRow[] {
  return operations
    ? [...rows]
    : rows.filter((row) => !hasOperationType(row.entryJson));
}

type LedgerMirrorSearchV1Options = LedgerMirrorSearchOptions & {
  readonly operations?: false;
};

type LedgerMirrorSearchV2Options = LedgerMirrorSearchOptions & {
  readonly operations: true;
};

export function searchLedgerMirror(
  reader: Reader,
  request: LedgerMirrorSearchRequestV2,
  now: Date | undefined,
  options: LedgerMirrorSearchV2Options,
): Promise<LedgerMirrorSearchResponseV2>;
export function searchLedgerMirror(
  reader: Reader,
  request: LedgerMirrorSearchRequest,
  now?: Date,
  options?: LedgerMirrorSearchV1Options,
): Promise<LedgerMirrorSearchResponse>;
export function searchLedgerMirror(
  reader: Reader,
  request: LedgerMirrorSearchRequest | LedgerMirrorSearchRequestV2,
  now: Date | undefined,
  options: LedgerMirrorSearchOptions,
): Promise<LedgerMirrorSearchResponse | LedgerMirrorSearchResponseV2>;

export async function searchLedgerMirror(
  reader: Reader,
  request: LedgerMirrorSearchRequest | LedgerMirrorSearchRequestV2,
  now: Date = new Date(),
  options: LedgerMirrorSearchOptions = {},
): Promise<LedgerMirrorSearchResponse | LedgerMirrorSearchResponseV2> {
  const operations = options.operations ?? false;
  const search = normalize(request, options);
  const hash = filterHash(search);
  const cursor =
    request.cursor === undefined
      ? null
      : decodeLedgerCursor(
          request.cursor,
          reader.id,
          hash,
          now.getTime(),
          search.readVersion,
        );
  const access = await searchAccess(search, reader, now, options);
  if (cursor !== null && cursor.accessHash !== access.hash) {
    throw ledgerCursorExpired();
  }
  if (access.clause === null || search.words?.length === 0) {
    return { entries: [], actors: [], nextCursor: null, hasMore: false };
  }
  const watermark = cursor?.watermark ?? (await currentWatermark());
  const { rows, snapshot } = await readPage(
    search,
    reader,
    access.clause,
    watermark,
    cursor,
  );
  if (cursor !== null && cursor.snapshot !== snapshot) {
    throw ledgerCursorExpired();
  }
  const safeRows = excludeOperations(rows, operations);
  const page = safeRows.slice(0, search.limit);
  const last = page.at(-1);
  const hasMore = safeRows.length > search.limit && last !== undefined;
  const nextCursor =
    hasMore && last !== undefined
      ? encodeLedgerCursor(
          {
            watermark,
            at: last.sortAt.toISOString(),
            entryId: last.entryId,
            filterHash: hash,
            accessHash: access.hash,
            snapshot,
            readVersion: search.readVersion,
            issuedAtMs: cursor?.issuedAtMs ?? now.getTime(),
          },
          reader.id,
        )
      : null;
  if (operations) {
    const entries = await mirrorEntriesV2(page, reader, search.readVersion);
    return {
      entries,
      actors: await actorLabels(entries),
      nextCursor,
      hasMore,
    };
  }
  const entries = await mirrorEntriesV1(page, reader, search.readVersion);
  return {
    entries,
    actors: await actorLabels(entries),
    nextCursor,
    hasMore,
  };
}
