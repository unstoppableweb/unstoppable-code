// ---------------------------------------------------------------------------
// Organization admin management for recommended connectors across projects.
//
// Mirrors `organization-connections.ts`'s `projectsByConnection` and
// `applyOrganizationConnectionProjects` so owners and admins can view every
// connector recommended in the organization or any active organization-visible
// project, and update every-project or per-project scope in one transaction.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT,
  ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX,
  RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT,
  resolveProjectRecommendedConnectorSet,
  type CapabilitySetupRecommendedConnectorRef,
  type CatalogOrganizationRecommendedConnectorsListResult,
  type OrganizationRecommendedConnector,
  type OrganizationRecommendedConnectorProject,
  type StoredProjectRecommendedConnectorSetup,
} from '@canopy/protocol/canopy-core';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import {
  createPrismaCapabilitySetupStore,
  deleteDismissalsLeaving,
} from './prisma-store';
import { tryLockOrganizationRecommendations } from './recommendation-lock';
import {
  recommendationsLeaving,
  type RecommendationsLeavingScope,
} from './recommended-connectors';
import {
  clip,
  recommendationItem,
  storedRecommendations,
  storedRecommendationSetup,
  type RecommendedCatalogServer,
} from './service';

export type OrganizationRecommendedConnectorErrorCode =
  | 'notFound'
  | 'notEditor'
  | 'invalidServer'
  | 'changed'
  | 'tooMany'
  | 'invalidArgument';

const MAX_CONCURRENT_RECOMMENDATION_WRITES = 4;
const activeRecommendationWriteOrgs = new Set<string>();

/**
 * Bounds concurrent bulk recommendation writes in this process before opening
 * a Prisma transaction, preventing an organization owner or admin from
 * exhausting the shared DB pool with overlapping updates.
 */
export async function withOrganizationRecommendationWriteGate<T>(
  organizationExternalId: string,
  run: () => Promise<T>,
): Promise<T> {
  if (
    activeRecommendationWriteOrgs.has(organizationExternalId) ||
    activeRecommendationWriteOrgs.size >= MAX_CONCURRENT_RECOMMENDATION_WRITES
  )
    throw changedElsewhere();
  activeRecommendationWriteOrgs.add(organizationExternalId);
  try {
    return await run();
  } finally {
    activeRecommendationWriteOrgs.delete(organizationExternalId);
  }
}

function isLockNotAvailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('code' in error && error.code === '55P03') return true;
  if (
    'meta' in error &&
    error.meta !== null &&
    typeof error.meta === 'object' &&
    'code' in error.meta &&
    error.meta.code === '55P03'
  )
    return true;
  return (
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.includes('55P03')
  );
}

export class OrganizationRecommendedConnectorError extends Error {
  constructor(
    readonly code: OrganizationRecommendedConnectorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OrganizationRecommendedConnectorError';
  }
}

export interface OrganizationRecommendedConnectorProjectRow {
  readonly id: number;
  readonly externalId: string;
  readonly name: string;
  readonly state: string;
  readonly visibility: string;
  readonly purpose: string;
  readonly recommendedConnectorSetup: unknown;
  readonly capabilitySetupRevision: number;
}

export interface OrganizationRecommendedConnectorsStore {
  /**
   * Runs `read` on one repeatable-read database snapshot so organization
   * defaults and project setups cannot come from opposite sides of a save.
   */
  snapshot?<T>(
    read: (store: OrganizationRecommendedConnectorsStore) => Promise<T>,
  ): Promise<T>;
  organization(
    externalId: string,
  ): Promise<{ readonly id: number; readonly externalId: string } | null>;
  role(
    organizationId: number,
    userId: number,
  ): Promise<'OWNER' | 'ADMIN' | 'MEMBER' | null>;
  /** Holds the caller's membership row (`FOR SHARE`) until commit. */
  lockRole(
    organizationId: number,
    userId: number,
  ): Promise<'OWNER' | 'ADMIN' | 'MEMBER' | null>;
  /** Exclusive organization recommendation lock + defaults/workspace rows. */
  lockOrganizationWrite(organizationId: number, userId: number): Promise<void>;
  readDefaults(organizationId: number): Promise<{
    readonly recommendedConnectorItems: unknown;
    readonly revision: number;
  } | null>;
  listProjects(
    organizationId: number,
  ): Promise<OrganizationRecommendedConnectorProjectRow[]>;
  writeProjectSetup(
    projectId: number,
    expectedRevision: number,
    recommendedConnectorSetup: StoredProjectRecommendedConnectorSetup,
  ): Promise<boolean>;
  writeDefaults(
    organizationId: number,
    expectedRevision: number,
    recommendedConnectorItems: readonly CapabilitySetupRecommendedConnectorRef[],
    userId: number,
  ): Promise<boolean>;
  deleteDismissals(
    organizationId: number,
    scopes: readonly RecommendationsLeavingScope[],
  ): Promise<void>;
  catalogServers(
    brandId: string,
    keys: readonly string[],
  ): Promise<RecommendedCatalogServer[]>;
}

export function createPrismaOrganizationRecommendedConnectorsStore(
  db: Prisma.TransactionClient,
): OrganizationRecommendedConnectorsStore {
  return {
    snapshot: (read) =>
      db === prisma
        ? prisma.$transaction(
            (tx) =>
              read(createPrismaOrganizationRecommendedConnectorsStore(tx)),
            { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
          )
        : read(createPrismaOrganizationRecommendedConnectorsStore(db)),
    async organization(externalId) {
      if (!isUuid(externalId)) return null;
      return db.organization.findFirst({
        where: { externalId, deletedAt: null },
        select: { id: true, externalId: true },
      });
    },
    async role(organizationId, userId) {
      const membership = await db.organizationUser.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
        select: { role: true },
      });
      return membership?.role ?? null;
    },
    async lockRole(organizationId, userId) {
      const rows = await db.$queryRaw<{ role: string }[]>`
        SELECT role FROM organization_users
        WHERE organization_id = ${organizationId} AND user_id = ${userId}
        FOR SHARE`;
      const role = rows[0]?.role;
      if (role === 'OWNER' || role === 'ADMIN' || role === 'MEMBER')
        return role;
      return null;
    },
    async lockOrganizationWrite(organizationId, userId) {
      if (!(await tryLockOrganizationRecommendations(db, organizationId)))
        throw changedElsewhere();
      await db.organizationCapabilityDefaults.createMany({
        data: [{ organizationId, revision: 1, updatedByUserId: userId }],
        skipDuplicates: true,
      });
      try {
        await db.$executeRaw`
          SELECT 1 FROM organization_capability_defaults
          WHERE organization_id = ${organizationId}
          FOR UPDATE NOWAIT`;
        await db.$executeRaw`
          SELECT 1 FROM tracked_workspaces
          WHERE owner_organization_id = ${organizationId}
          FOR UPDATE NOWAIT`;
      } catch (error) {
        if (isLockNotAvailableError(error)) throw changedElsewhere();
        throw error;
      }
    },
    async readDefaults(organizationId) {
      return db.organizationCapabilityDefaults.findUnique({
        where: { organizationId },
        select: { recommendedConnectorItems: true, revision: true },
      });
    },
    async listProjects(organizationId) {
      const rows = await db.trackedWorkspace.findMany({
        where: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: organizationId,
        },
        select: {
          id: true,
          externalId: true,
          name: true,
          state: true,
          visibility: true,
          purpose: true,
          recommendedConnectorSetup: true,
          capabilitySetupRevision: true,
        },
      });
      return rows.filter((row) => row.state !== 'DELETED');
    },
    async writeProjectSetup(
      projectId,
      expectedRevision,
      recommendedConnectorSetup,
    ) {
      const written = await db.trackedWorkspace.updateMany({
        where: {
          id: projectId,
          capabilitySetupRevision: expectedRevision,
        },
        data: {
          recommendedConnectorSetup,
          capabilitySetupRevision: { increment: 1 },
        },
      });
      return written.count > 0;
    },
    async writeDefaults(
      organizationId,
      expectedRevision,
      recommendedConnectorItems,
      userId,
    ) {
      const written = await db.organizationCapabilityDefaults.updateMany({
        where: {
          organizationId,
          revision: expectedRevision,
        },
        data: {
          recommendedConnectorItems: [...recommendedConnectorItems],
          revision: { increment: 1 },
          updatedByUserId: userId,
        },
      });
      return written.count > 0;
    },
    deleteDismissals: (organizationId, scopes) =>
      deleteDismissalsLeaving(db, organizationId, scopes),
    catalogServers: (brandId, keys) =>
      createPrismaCapabilitySetupStore(db).catalogServers(brandId, keys),
  };
}

export const prismaOrganizationRecommendedConnectorsStore =
  createPrismaOrganizationRecommendedConnectorsStore(prisma);

function isAdminVisibleProject(
  project: Pick<
    OrganizationRecommendedConnectorProjectRow,
    'state' | 'visibility' | 'purpose'
  >,
): boolean {
  return (
    project.state === 'ACTIVE' &&
    project.visibility === 'ORGANIZATION' &&
    project.purpose === 'PROJECT'
  );
}

async function requireAdminOrganization(
  store: Pick<OrganizationRecommendedConnectorsStore, 'organization' | 'role'>,
  userId: number,
  organizationExternalId: string,
): Promise<{ readonly id: number; readonly externalId: string }> {
  const organization = await store.organization(organizationExternalId);
  const role = organization ? await store.role(organization.id, userId) : null;
  if (!organization || role === null)
    throw new OrganizationRecommendedConnectorError(
      'notFound',
      'The organization was not found.',
    );
  if (role !== 'OWNER' && role !== 'ADMIN')
    throw new OrganizationRecommendedConnectorError(
      'notEditor',
      'Only organization owners and admins manage organization recommended connectors.',
    );
  return organization;
}

/**
 * Refuses anyone but the organization's owners and admins. Used before and
 * after keyed replay so a demoted caller never receives a stored outcome.
 */
export async function assertOrganizationRecommendedConnectorsAdmin(
  userId: number,
  organizationExternalId: string,
  store: Pick<
    OrganizationRecommendedConnectorsStore,
    'organization' | 'role'
  > = prismaOrganizationRecommendedConnectorsStore,
): Promise<void> {
  await requireAdminOrganization(store, userId, organizationExternalId);
}

const compareStrings = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

function compareProjects(
  a: OrganizationRecommendedConnectorProject,
  b: OrganizationRecommendedConnectorProject,
): number {
  return (
    a.name.localeCompare(b.name, 'en') ||
    compareStrings(a.name, b.name) ||
    compareStrings(a.id, b.id)
  );
}

function fingerprintProjectIds(
  prefix: string,
  projectIds: readonly string[],
): string {
  const hash = createHash('sha256');
  hash.update(prefix);
  for (const id of [...projectIds].sort(compareStrings)) {
    hash.update('\0');
    hash.update(id);
  }
  return hash.digest('hex');
}

function affectedProjectsFingerprintOf(
  organizationDefault: boolean,
  affectedProjectIds: readonly string[],
): string {
  return fingerprintProjectIds(
    `affected:v1:${organizationDefault ? '1' : '0'}`,
    affectedProjectIds,
  );
}

/**
 * Order-sensitive fingerprint bound into `nextProjectsCursor` so a project
 * rename that shifts name-ordered pagination between pages invalidates the
 * cursor, while keeping `affectedProjectsFingerprint` order-independent for
 * write preconditions.
 */
function orderedProjectListFingerprintOf(
  organizationDefault: boolean,
  orderedProjectIds: readonly string[],
): string {
  const hash = createHash('sha256');
  hash.update(`projects-order:v1:${organizationDefault ? '1' : '0'}`);
  for (const id of orderedProjectIds) {
    hash.update('\0');
    hash.update(id);
  }
  return hash.digest('hex');
}

function visibleProjectsFingerprintOf(
  projects: readonly OrganizationRecommendedConnectorProjectRow[],
): string {
  return fingerprintProjectIds(
    'visible:v1',
    projects.filter(isAdminVisibleProject).map((project) => project.externalId),
  );
}

function overviewFingerprintOf(
  items: readonly OrganizationRecommendedConnector[],
): string {
  const hash = createHash('sha256');
  hash.update('overview:v1');
  for (const item of items) {
    hash.update('\0');
    hash.update(item.serverKey);
    hash.update(':');
    hash.update(item.affectedProjectsFingerprint ?? '');
  }
  return hash.digest('hex');
}

interface ParsedSnapshotCursor {
  readonly offset: number;
  readonly fingerprint: string | null;
}

function parseSnapshotCursor(
  cursor: string | undefined,
  label: string,
): ParsedSnapshotCursor {
  if (cursor === undefined) return { offset: 0, fingerprint: null };
  const match = /^(\d+)(?::([0-9a-f]{64}))?$/.exec(cursor);
  if (!match)
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      `Invalid ${label}.`,
    );
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      `Invalid ${label}.`,
    );
  return { offset, fingerprint: match[2] ?? null };
}

/**
 * Projects each recommended connector's active, organization-visible projects
 * and exclusions from the organization defaults and active projects.
 */
async function buildOrganizationRecommendedConnectors(
  store: Pick<OrganizationRecommendedConnectorsStore, 'catalogServers'>,
  brandId: string,
  defaults: readonly CapabilitySetupRecommendedConnectorRef[],
  projects: readonly OrganizationRecommendedConnectorProjectRow[],
  options: {
    readonly onlyServerKey?: string;
    readonly projectsCursor?: ParsedSnapshotCursor;
    readonly overviewCursor?: ParsedSnapshotCursor;
    readonly query?: string;
  } = {},
): Promise<{
  readonly items: OrganizationRecommendedConnector[];
  readonly totalCount: number;
  readonly nextCursor: string | null;
  readonly nextProjectsCursor: string | null;
  readonly affectedProjectsFingerprint?: string;
}> {
  const { onlyServerKey } = options;
  const projectsCursor = options.projectsCursor ?? {
    offset: 0,
    fingerprint: null,
  };
  const overviewCursor = options.overviewCursor ?? {
    offset: 0,
    fingerprint: null,
  };
  const defaultKeys = new Set(defaults.map((ref) => ref.serverKey));
  const includedByServer = new Map<
    string,
    OrganizationRecommendedConnectorProject[]
  >();
  const excludedByServer = new Map<
    string,
    OrganizationRecommendedConnectorProject[]
  >();
  const allKeys = new Set<string>(defaultKeys);

  const append = (
    map: Map<string, OrganizationRecommendedConnectorProject[]>,
    key: string,
    project: OrganizationRecommendedConnectorProject,
  ): void => {
    const list = map.get(key) ?? [];
    list.push(project);
    map.set(key, list);
  };

  for (const project of projects) {
    if (!isAdminVisibleProject(project)) continue;
    const entry: OrganizationRecommendedConnectorProject = {
      id: project.externalId,
      name: clip(project.name, 512),
    };
    const effective = resolveProjectRecommendedConnectorSet({
      organizationDefaults: defaults,
      setup: storedRecommendationSetup(project.recommendedConnectorSetup),
    });
    const effectiveKeys = new Set(effective.map(({ ref }) => ref.serverKey));
    for (const key of effectiveKeys) {
      if (onlyServerKey !== undefined && key !== onlyServerKey) continue;
      allKeys.add(key);
      append(includedByServer, key, entry);
    }
    for (const ref of defaults) {
      if (onlyServerKey !== undefined && ref.serverKey !== onlyServerKey)
        continue;
      if (!effectiveKeys.has(ref.serverKey))
        append(excludedByServer, ref.serverKey, entry);
    }
  }

  const keys =
    onlyServerKey === undefined
      ? [...allKeys]
      : defaultKeys.has(onlyServerKey) || includedByServer.has(onlyServerKey)
        ? [onlyServerKey]
        : [];

  if (keys.length === 0) {
    if (onlyServerKey !== undefined) {
      const emptyFp = affectedProjectsFingerprintOf(false, []);
      const emptyOrderFp = orderedProjectListFingerprintOf(false, []);
      if (
        projectsCursor.fingerprint !== null &&
        projectsCursor.fingerprint !== emptyOrderFp
      )
        throw changedElsewhere();
      return {
        items: [],
        totalCount: 0,
        nextCursor: null,
        nextProjectsCursor: null,
        affectedProjectsFingerprint: emptyFp,
      };
    }
    const emptyOverviewFp = overviewFingerprintOf([]);
    if (
      overviewCursor.fingerprint !== null &&
      overviewCursor.fingerprint !== emptyOverviewFp
    )
      throw changedElsewhere();
    return {
      items: [],
      totalCount: 0,
      nextCursor: null,
      nextProjectsCursor: null,
    };
  }

  const catalog = new Map(
    (await store.catalogServers(brandId, keys)).map((record) => [
      record.key,
      record,
    ]),
  );

  let nextProjectsCursor: string | null = null;
  let singleAffectedFingerprint: string | undefined;
  const allItems = keys
    .map((serverKey): OrganizationRecommendedConnector => {
      const ref: CapabilitySetupRecommendedConnectorRef = {
        kind: 'recommendedConnector',
        serverKey,
      };
      const described = recommendationItem(ref, catalog.get(serverKey));
      const organizationDefault = defaultKeys.has(serverKey);
      const sortedIncluded = (includedByServer.get(serverKey) ?? []).sort(
        compareProjects,
      );
      const orderedIds = sortedIncluded.map((project) => project.id);
      const affectedFp = affectedProjectsFingerprintOf(
        organizationDefault,
        orderedIds,
      );
      const orderFp = orderedProjectListFingerprintOf(
        organizationDefault,
        orderedIds,
      );
      if (onlyServerKey !== undefined) {
        if (
          projectsCursor.fingerprint !== null &&
          projectsCursor.fingerprint !== orderFp
        )
          throw changedElsewhere();
        singleAffectedFingerprint = affectedFp;
      }
      const start = onlyServerKey === undefined ? 0 : projectsCursor.offset;
      const end = start + ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX;
      const recommendedProjects = sortedIncluded.slice(start, end);
      if (onlyServerKey !== undefined && end < sortedIncluded.length) {
        nextProjectsCursor = `${end}:${orderFp}`;
      }
      const excludedProjects = organizationDefault
        ? (excludedByServer.get(serverKey) ?? [])
            .sort(compareProjects)
            .slice(0, ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX)
        : [];
      return {
        ref,
        serverKey,
        name: described.name,
        logoUrl: described.logoUrl,
        desktopOnly: described.desktopOnly,
        available: described.available,
        organizationDefault,
        projects: recommendedProjects,
        excludedProjects,
        projectCount: sortedIncluded.length,
        affectedProjectsFingerprint: affectedFp,
      };
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en') ||
        compareStrings(a.serverKey, b.serverKey),
    );

  if (onlyServerKey !== undefined) {
    return {
      items: allItems,
      totalCount: allItems.length,
      nextCursor: null,
      nextProjectsCursor,
      ...(singleAffectedFingerprint === undefined
        ? {}
        : { affectedProjectsFingerprint: singleAffectedFingerprint }),
    };
  }

  const needle = (options.query ?? '').trim().toLocaleLowerCase();
  const filtered =
    needle === ''
      ? allItems
      : allItems.filter(
          (item) =>
            item.name.toLocaleLowerCase().includes(needle) ||
            item.serverKey.toLocaleLowerCase().includes(needle),
        );
  const overviewFp = overviewFingerprintOf(filtered);
  if (
    overviewCursor.fingerprint !== null &&
    overviewCursor.fingerprint !== overviewFp
  )
    throw changedElsewhere();

  const start = overviewCursor.offset;
  const end = start + RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT;
  const page = filtered.slice(start, end);
  const nextCursor = end < filtered.length ? `${end}:${overviewFp}` : null;
  return {
    items: page,
    totalCount: filtered.length,
    nextCursor,
    nextProjectsCursor: null,
  };
}

/**
 * Lists every connector recommended in the organization's defaults or in at
 * least one active, organization-visible project. Owners and admins only.
 */
export async function listOrganizationRecommendedConnectors(
  store: OrganizationRecommendedConnectorsStore,
  userId: number,
  organizationExternalId: string,
  brandId: string,
  options?: {
    readonly cursor?: string;
    readonly query?: string;
    readonly serverKey?: string;
    readonly projectsCursor?: string;
  },
): Promise<CatalogOrganizationRecommendedConnectorsListResult> {
  if (options?.projectsCursor !== undefined && options.serverKey === undefined)
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      'projectsCursor requires serverKey.',
    );
  if (
    options?.serverKey !== undefined &&
    (options.cursor !== undefined || options.query !== undefined)
  )
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      'cursor and query cannot be combined with serverKey.',
    );
  const projectsCursor = parseSnapshotCursor(
    options?.projectsCursor,
    'projects cursor',
  );
  const overviewCursor = parseSnapshotCursor(options?.cursor, 'cursor');
  const organization = await requireAdminOrganization(
    store,
    userId,
    organizationExternalId,
  );
  const both = (reader: OrganizationRecommendedConnectorsStore) =>
    Promise.all([
      reader.readDefaults(organization.id),
      reader.listProjects(organization.id),
    ]);
  const [defaultsRow, projects] = store.snapshot
    ? await store.snapshot(both)
    : await both(store);
  const defaults = storedRecommendations(
    defaultsRow?.recommendedConnectorItems,
  );
  const built = await buildOrganizationRecommendedConnectors(
    store,
    brandId,
    defaults,
    projects,
    {
      ...(options?.serverKey === undefined
        ? {}
        : { onlyServerKey: options.serverKey }),
      projectsCursor,
      overviewCursor,
      ...(options?.query === undefined ? {} : { query: options.query }),
    },
  );
  return {
    organizationId: organization.externalId,
    items: built.items,
    organizationDefaultCount: defaults.length,
    visibleProjectsFingerprint: visibleProjectsFingerprintOf(projects),
    ...(options?.serverKey === undefined
      ? { nextCursor: built.nextCursor, totalCount: built.totalCount }
      : {
          nextProjectsCursor: built.nextProjectsCursor,
          ...(built.affectedProjectsFingerprint === undefined
            ? {}
            : {
                affectedProjectsFingerprint: built.affectedProjectsFingerprint,
              }),
        }),
  };
}

export interface OrganizationRecommendedConnectorProjectsInput {
  readonly serverKey: string;
  readonly everyProject: boolean;
  readonly expectedEveryProject: boolean;
  readonly changes: readonly {
    readonly projectId: string;
    readonly recommend: boolean;
    readonly recommending: boolean;
  }[];
  readonly applyEveryVisibleProject?: boolean;
  readonly removeEverywhere?: boolean;
  readonly expectedAffectedProjectsFingerprint?: string;
  readonly expectedVisibleProjectsFingerprint?: string;
}

function changedElsewhere(): OrganizationRecommendedConnectorError {
  return new OrganizationRecommendedConnectorError(
    'changed',
    'Someone else changed where this connector is recommended. Read it again and retry.',
  );
}

function tooManyRecommendations(): OrganizationRecommendedConnectorError {
  return new OrganizationRecommendedConnectorError(
    'tooMany',
    `A project or the organization's defaults can recommend at most ${CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT} connectors.`,
  );
}

/**
 * Computes one project's next `{ added, removed }` for `ref` under the next
 * organization defaults, changing as little as possible and pruning stale
 * switch-offs when room is needed for a new exclusion.
 */
function projectRecommendationsWithScope(
  current: StoredProjectRecommendedConnectorSetup,
  ref: CapabilitySetupRecommendedConnectorRef,
  recommend: boolean,
  defaultOn: boolean,
  nextDefaultKeys: ReadonlySet<string>,
): StoredProjectRecommendedConnectorSetup {
  const others = (refs: readonly CapabilitySetupRecommendedConnectorRef[]) =>
    refs.filter((item) => item.serverKey !== ref.serverKey);
  const wasAdded = current.added.some(
    (item) => item.serverKey === ref.serverKey,
  );
  const wasRemoved = current.removed.some(
    (item) => item.serverKey === ref.serverKey,
  );
  const added = recommend
    ? defaultOn
      ? current.added
      : wasAdded
        ? current.added
        : [...current.added, ref]
    : others(current.added);

  let removed: CapabilitySetupRecommendedConnectorRef[];
  if (!defaultOn) {
    removed = current.removed;
  } else if (recommend) {
    removed = wasAdded ? current.removed : others(current.removed);
  } else if (wasRemoved) {
    removed = current.removed;
  } else {
    const kept = [...others(current.removed)];
    while (kept.length >= CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT) {
      const staleIndex = kept.findIndex(
        (stored) => !nextDefaultKeys.has(stored.serverKey),
      );
      if (staleIndex < 0) throw tooManyRecommendations();
      kept.splice(staleIndex, 1);
    }
    removed = [...kept, ref];
  }

  if (
    added.length > CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT ||
    removed.length > CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT
  )
    throw tooManyRecommendations();

  return { added, removed };
}

/**
 * Updates where one connector is recommended across the organization and its
 * active, organization-visible projects in one transaction.
 */
export async function applyOrganizationRecommendedConnectorProjects(
  store: OrganizationRecommendedConnectorsStore,
  userId: number,
  organizationExternalId: string,
  brandId: string,
  input: OrganizationRecommendedConnectorProjectsInput,
): Promise<OrganizationRecommendedConnector | null> {
  if (input.removeEverywhere && input.everyProject)
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      'removeEverywhere requires everyProject to be false.',
    );
  if (input.applyEveryVisibleProject && !input.everyProject)
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      'applyEveryVisibleProject requires everyProject to be true.',
    );
  if (
    input.applyEveryVisibleProject &&
    input.expectedVisibleProjectsFingerprint === undefined
  )
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      'applyEveryVisibleProject requires expectedVisibleProjectsFingerprint.',
    );
  if (
    input.expectedAffectedProjectsFingerprint !== undefined &&
    !input.removeEverywhere &&
    !input.applyEveryVisibleProject
  )
    throw new OrganizationRecommendedConnectorError(
      'invalidArgument',
      'expectedAffectedProjectsFingerprint requires removeEverywhere or applyEveryVisibleProject.',
    );
  const organization = await requireAdminOrganization(
    store,
    userId,
    organizationExternalId,
  );
  const heldRole = await store.lockRole(organization.id, userId);
  if (heldRole !== 'OWNER' && heldRole !== 'ADMIN')
    throw new OrganizationRecommendedConnectorError(
      'notEditor',
      'Only organization owners and admins manage organization recommended connectors.',
    );

  await store.lockOrganizationWrite(organization.id, userId);

  const defaultsRow = await store.readDefaults(organization.id);
  if (!defaultsRow) throw changedElsewhere();

  const defaults = storedRecommendations(defaultsRow.recommendedConnectorItems);
  const ref: CapabilitySetupRecommendedConnectorRef = {
    kind: 'recommendedConnector',
    serverKey: input.serverKey,
  };
  const wasDefault = defaults.some((item) => item.serverKey === ref.serverKey);
  if (wasDefault !== input.expectedEveryProject) throw changedElsewhere();

  const projects = await store.listProjects(organization.id);
  const byId = new Map(
    projects.map((project) => [project.externalId, project]),
  );

  const isRecommendedIn = (setup: unknown): boolean =>
    resolveProjectRecommendedConnectorSet({
      organizationDefaults: defaults,
      setup: storedRecommendationSetup(setup),
    }).some((item) => item.ref.serverKey === ref.serverKey);

  const changes = new Map<string, boolean>();
  let addingAnywhere = !wasDefault && input.everyProject;

  for (const change of input.changes) {
    if (changes.has(change.projectId))
      throw new OrganizationRecommendedConnectorError(
        'invalidArgument',
        'Duplicate project in changes.',
      );
    const project = byId.get(change.projectId);
    if (!project || !isAdminVisibleProject(project))
      throw new OrganizationRecommendedConnectorError(
        'notFound',
        'The project was not found.',
      );
    if (
      isRecommendedIn(project.recommendedConnectorSetup) !== change.recommending
    )
      throw changedElsewhere();
    if (change.recommend && !change.recommending) addingAnywhere = true;
    changes.set(project.externalId, change.recommend);
  }

  if (input.expectedVisibleProjectsFingerprint !== undefined) {
    if (
      visibleProjectsFingerprintOf(projects) !==
      input.expectedVisibleProjectsFingerprint
    )
      throw changedElsewhere();
  }

  if (input.expectedAffectedProjectsFingerprint !== undefined) {
    const affectedIds = projects
      .filter(
        (project) =>
          isAdminVisibleProject(project) &&
          isRecommendedIn(project.recommendedConnectorSetup),
      )
      .map((project) => project.externalId);
    if (
      affectedProjectsFingerprintOf(wasDefault, affectedIds) !==
      input.expectedAffectedProjectsFingerprint
    )
      throw changedElsewhere();
  }

  if (input.applyEveryVisibleProject) {
    for (const recommend of changes.values()) {
      if (recommend)
        throw new OrganizationRecommendedConnectorError(
          'invalidArgument',
          'applyEveryVisibleProject changes may only list excluded projects.',
        );
    }
    if (!addingAnywhere) {
      for (const project of projects) {
        if (!isAdminVisibleProject(project)) continue;
        if (
          !isRecommendedIn(project.recommendedConnectorSetup) &&
          changes.get(project.externalId) !== false
        ) {
          addingAnywhere = true;
          break;
        }
      }
    }
  }

  // When removing a recommendation everywhere, verify under the write lock
  // that the complete set of affected active, organization-visible projects
  // still matches what the admin confirmed (by server-issued fingerprint when
  // supplied, supporting >2,048 projects, or by explicit changes otherwise).
  const removeAllVisibleByFingerprint =
    Boolean(input.removeEverywhere) &&
    input.expectedAffectedProjectsFingerprint !== undefined;
  if (input.removeEverywhere) {
    for (const recommend of changes.values()) {
      if (recommend)
        throw new OrganizationRecommendedConnectorError(
          'invalidArgument',
          'removeEverywhere cannot turn recommendations on.',
        );
    }
    if (!removeAllVisibleByFingerprint) {
      for (const project of projects) {
        if (!isAdminVisibleProject(project)) continue;
        if (!isRecommendedIn(project.recommendedConnectorSetup)) continue;
        if (changes.get(project.externalId) !== false) throw changedElsewhere();
      }
    }
  }

  // Only newly recommended servers are checked against the brand's active,
  // hosted-connectable catalog; removing or adjusting an already-stored
  // unavailable server stays allowed.
  if (addingAnywhere) {
    const [record] = await store.catalogServers(brandId, [ref.serverKey]);
    if (!record?.available)
      throw new OrganizationRecommendedConnectorError(
        'invalidServer',
        'The recommended connector is not available for hosted sign-in.',
      );
  }

  const defaultOn = input.everyProject;
  const nextDefaults = defaultOn
    ? wasDefault
      ? defaults
      : [...defaults, ref]
    : defaults.filter((item) => item.serverKey !== ref.serverKey);
  if (nextDefaults.length > CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT)
    throw tooManyRecommendations();
  const nextDefaultKeys = new Set(nextDefaults.map((item) => item.serverKey));

  const projectTransitions: Array<{
    readonly externalId: string;
    readonly before: unknown;
    readonly after: unknown;
  }> = [];
  const updatedProjects: OrganizationRecommendedConnectorProjectRow[] = [];

  for (const project of projects) {
    if (!isAdminVisibleProject(project)) {
      // Unlisted projects (private, archived, default chats) are outside the
      // organization admin's bulk project scope: never write to their
      // project-owned setup or consume their exclusion slots. They keep their
      // own additions and exclusions untouched and inherit defaults naturally.
      projectTransitions.push({
        externalId: project.externalId,
        before: project.recommendedConnectorSetup,
        after: project.recommendedConnectorSetup,
      });
      updatedProjects.push(project);
      continue;
    }
    const current = storedRecommendationSetup(
      project.recommendedConnectorSetup,
    );
    const wasRecommended = isRecommendedIn(project.recommendedConnectorSetup);
    const recommend =
      changes.get(project.externalId) ??
      (removeAllVisibleByFingerprint
        ? false
        : input.applyEveryVisibleProject
          ? true
          : wasRecommended);
    const next = projectRecommendationsWithScope(
      current,
      ref,
      recommend,
      defaultOn,
      nextDefaultKeys,
    );
    projectTransitions.push({
      externalId: project.externalId,
      before: project.recommendedConnectorSetup,
      after: next,
    });
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      const ok = await store.writeProjectSetup(
        project.id,
        project.capabilitySetupRevision,
        next,
      );
      if (!ok) throw changedElsewhere();
      updatedProjects.push({
        ...project,
        recommendedConnectorSetup: next,
        capabilitySetupRevision: project.capabilitySetupRevision + 1,
      });
    } else {
      updatedProjects.push(project);
    }
  }

  const defaultsWritten = await store.writeDefaults(
    organization.id,
    defaultsRow.revision,
    nextDefaults,
    userId,
  );
  if (!defaultsWritten) throw changedElsewhere();

  const leaving = recommendationsLeaving(
    { before: defaultsRow.recommendedConnectorItems, after: nextDefaults },
    projectTransitions,
  );
  if (leaving.length > 0)
    await store.deleteDismissals(organization.id, leaving);

  const built = await buildOrganizationRecommendedConnectors(
    store,
    brandId,
    nextDefaults,
    updatedProjects,
    { onlyServerKey: ref.serverKey },
  );
  return built.items[0] ?? null;
}
