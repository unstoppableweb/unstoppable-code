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

/*
 * Mirror search (phase 12, LD03, P12). Searches the reader's own scopes on
 * every device ("mine", the default), or teammates' scopes an organization of
 * the reader can read right now ("teammates"). The first page captures a
 * snapshot watermark over every entry version; later pages read each entry's
 * latest version at or below it, so a status or owner change cannot move an
 * entry between pages. The watermark counts every account's rows, so it
 * travels only inside the sealed cursor and is never returned.
 *
 * Version IDs are taken before their push commits, so a push in flight at the
 * first page can commit below the watermark afterwards and reorder what later
 * pages read. Each page therefore fingerprints the versions its snapshot
 * holds for the reader, in the statement that reads the page; a later page
 * with another fingerprint is refused, and the reader searches again.
 *
 * Access is rechecked on every page and overrides the snapshot; a cursor
 * taken before the reader's access changed is refused. Query words are bound
 * parameters, never query syntax.
 *
 * Reads negotiate a version (CAN-4545). Version 1, the default, never sees a
 * global scope. Version 2 also reads the reader's own global scopes and,
 * among teammates, global scopes of organizations the reader can read now,
 * through a live global audience naming the scope's pinned owner. The version
 * is part of a cursor's identity. A browser account search may also ask for
 * the reader's own scopes beside their teammates', in the same statement.
 */

/** Internal options; the bearer route passes only the read version. */
export interface LedgerMirrorSearchOptions {
  /** Teammate audiences of these organizations only (an agent's grant). */
  readonly organizationIds?: readonly number[];
  /** 1 (the default) never reads a global scope. */
  readonly readVersion?: LedgerMirrorReadVersion;
  /** With `teammates`: the reader's own scopes as well, in one search. */
  readonly includeOwnScopes?: boolean;
  /** Operations, parents and the V2 search fields, for a client that asked. */
  readonly operations?: boolean;
  /**
   * Server callers only (CAN-6422): one of the reader's own Ledgers, `self`
   * as one actor of it rather than the person, and entries by any of these
   * authors. The web core's cloud Ledger reads set them for an agent; no
   * route takes them from a request.
   */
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

/**
 * A row of the page statement. The fingerprint is always there; the entry is
 * null in the one row an empty page returns.
 */
type RawSearchRow = { readonly snapshot: string } & {
  readonly [Key in keyof SearchRow]: SearchRow[Key] | null;
};

interface SearchPage {
  readonly rows: SearchRow[];
  /** How many versions the snapshot holds for the reader, and their ID sum. */
  readonly snapshot: string;
}

/** The fingerprint of a snapshot that holds no version for the reader. */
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

/** Literal words the way local search keeps them: letters or digits only. */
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
  /** Own scopes beside teammates'; only ever true for `teammates`. */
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
  /** undefined means unfiltered; null selects entries with no parent. */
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

/**
 * SHA-256 of every filter, the sort, the read version and whether own scopes
 * join teammates'; the page size is not a filter. A version-1 search without
 * own scopes hashes exactly as it did before either existed.
 */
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
        // Left out when unset, so a search without it hashes as before.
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
    // Each word matches the start of a word, as local search does: "say h"
    // finds "Say hello". The word stays a bound parameter: Postgres splits it
    // into lexemes, which become a phrase whose last lexeme is a prefix. A
    // hyphenated word or a URL is kept whole beside its parts, and a whole
    // token would have to match exactly, so it is dropped: "parser-rec"
    // matches "parser-recovery", and "example.com/gu" a URL, by their parts.
    // Each lexeme is quoted for tsquery, its quotes (chr(39)) and backslashes
    // (chr(92)) doubled. A word with no lexeme ("½") is an empty query, which
    // `&&` leaves out.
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
  /** Which scopes the reader may search; null when none can match. */
  readonly clause: Prisma.Sql | null;
  /** A digest of what the reader may read; a cursor is bound to it. */
  readonly hash: string;
}

/** A reader's own scopes: the cursor already names the reader. */
const OWN_ACCESS_HASH = 'own';

/** SHA-256 of the projects whose teammates' scopes the reader may read. */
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

/**
 * SHA-256 of everything a version-2 or own-and-teammates search may read: the
 * projects and the organizations whose global scopes it reads, and the read
 * version, so neither a new grant nor another version continues a cursor.
 */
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
  // A version-1 reader parses scope kinds strictly: no global scope at all.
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
  // A version-2 page reads the reader's organizations once, for both grants.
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
    // The writer must still belong to the organization, too. A project
    // audience never admits a global scope.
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
    // A global audience names the organization the scope is pinned to, which
    // the reader can read now, and whose member the writer still is.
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

/** Labels of every author and owner on the page, per scope. */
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

/**
 * One page of rows, one more than the limit, from the snapshot, with the
 * snapshot's fingerprint. One statement reads both, so they describe one
 * state of the mirror.
 */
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

/**
 * The rows a reader may receive, each with where it was written. A global
 * row carries its owner, and its organization's name only for a reader who
 * belongs to it now. A version-1 reader never receives a global row; a global
 * row whose owner cannot be read is dropped rather than shown without one.
 */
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

/** V1 search items omit parents and never return operations. */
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
    // SQL excludes OPERATION rows. Keep this second check as a response-level
    // guard in case a query change or stale projection lets one through.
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

/** V2 search items retain operation and parent fields. */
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
  // What the reader may read changed after the first page: no later page
  // continues it, and the reader searches again.
  if (cursor !== null && cursor.accessHash !== access.hash) {
    throw ledgerCursorExpired();
  }
  // No scope to read, or a query with no word: nothing can match.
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
  // A push that was in flight at the first page committed below the
  // watermark: what later pages read is no longer what the first one read.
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
            // The snapshot ages from its first page, not from each page.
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
