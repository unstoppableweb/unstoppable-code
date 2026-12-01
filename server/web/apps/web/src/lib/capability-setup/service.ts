// ---------------------------------------------------------------------------
// Organization capability defaults and organization project setups
// (CAN-6236, CAN-6237, CAN-6238; spec FR-4.1, FR-4.2, FR-5).
//
// One service behind `core.catalog.organizationDefaults.*` and
// `core.catalog.projectSetup.*`. It owns the permission rules, the revision
// compare-and-set, item validation and resolution; the store is the only part
// that touches Prisma, so the rules run unchanged against a test store.
//
// Organization owners and admins stand in for a project admin until a project
// role exists (CAN-6234): they change the organization's defaults, and a
// caller who may administer a project (an owner or admin of an
// organization-visible project, or the member who created a member project)
// changes that project's setup. Members read.
// ---------------------------------------------------------------------------

import {
  CAPABILITY_SETUP_DESCRIPTION_MAX_LENGTH,
  CAPABILITY_SETUP_ITEM_LIMIT,
  CAPABILITY_SETUP_NAME_MAX_LENGTH,
  StoredOrganizationCapabilityDefaultsSchema,
  StoredOrganizationConnectorDefaultsSchema,
  StoredProjectCapabilitySetupSchema,
  capabilitySetupItemKey,
  resolveProjectCapabilitySet,
  resolveProjectConnectorSet,
  uniqueCapabilitySetupItemRefs,
  uniqueConnectorRefs,
  type CapabilitySetupConnectorItem,
  type CapabilitySetupConnectorRef,
  type CapabilitySetupItem,
  type CapabilitySetupItemRef,
  type CatalogOrganizationDefaultsGetResult,
  type CatalogProjectConnectorSetup,
  type CatalogProjectSetupGetResult,
  type ResolvedProjectConnector,
  type StoredProjectCapabilitySetup,
  type StoredProjectConnectorSetup,
} from '@canopy/protocol/canopy-core';

export type OrganizationItemKind = 'skill' | 'plugin' | 'agent' | 'pipeline';

/** An organization-ownable item as the store finds it. */
export interface OrganizationItemRecord {
  readonly kind: OrganizationItemKind;
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** The internal id of the owning organization, or null when not one. */
  readonly ownerOrganizationId: number | null;
}

/** An organization connection (`McpConnection`) as the store finds it. */
export interface ConnectorRecord {
  readonly id: string;
  /** Its label, else the service's name. */
  readonly name: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly identityKind: CapabilitySetupConnectorItem['identityKind'];
  readonly status: CapabilitySetupConnectorItem['status'];
  /** The internal id of the owning organization, or null for a person's. */
  readonly ownerOrganizationId: number | null;
}

export interface CapabilitySetupOrganization {
  readonly id: number;
  readonly externalId: string;
}

export interface CapabilitySetupProjectAccess {
  readonly trackedWorkspaceId: number;
  readonly projectExternalId: string;
  readonly organization: CapabilitySetupOrganization;
  readonly canRead: boolean;
  readonly canEdit: boolean;
}

export type CompareAndSetResult =
  | { readonly ok: true; readonly revision: number }
  | { readonly ok: false };

export interface CapabilitySetupStore {
  /**
   * Runs `read` on one database snapshot, for reads that must agree: a
   * project's setup and the organization's defaults, which the connector
   * projects update changes in one commit. Without it, reads run as they are.
   */
  snapshot?<T>(read: (store: CapabilitySetupStore) => Promise<T>): Promise<T>;
  organization(externalId: string): Promise<CapabilitySetupOrganization | null>;
  /** The caller's role in the organization, or null for a non-member. */
  role(
    organizationId: number,
    userId: number,
  ): Promise<'OWNER' | 'ADMIN' | 'MEMBER' | null>;
  /** Organization-owned projects only; null when the caller can't reach it. */
  projectAccess(
    userId: number,
    projectExternalId: string,
  ): Promise<CapabilitySetupProjectAccess | null>;
  readDefaults(organizationId: number): Promise<{
    readonly items: unknown;
    readonly connectorItems: unknown;
    readonly revision: number;
  }>;
  writeDefaults(
    organizationId: number,
    defaults: {
      readonly items: readonly CapabilitySetupItemRef[];
      readonly connectorItems: readonly CapabilitySetupConnectorRef[];
    },
    expectedRevision: number,
    userId: number,
  ): Promise<CompareAndSetResult>;
  readProjectSetup(
    trackedWorkspaceId: number,
  ): Promise<{ readonly setup: unknown; readonly revision: number }>;
  writeProjectSetup(
    trackedWorkspaceId: number,
    setup: StoredProjectCapabilitySetup,
    expectedRevision: number,
  ): Promise<CompareAndSetResult>;
  /** The records `refs` name, whoever owns them; absent ids are left out. */
  items(
    refs: readonly { kind: OrganizationItemKind; id: string }[],
  ): Promise<OrganizationItemRecord[]>;
  /** Every item the organization owns, for its defaults page. */
  ownedItems(organizationId: number): Promise<OrganizationItemRecord[]>;
  /** The connections `ids` name, whoever owns them; absent ids left out. */
  connections(ids: readonly string[]): Promise<ConnectorRecord[]>;
  /** Every connection the organization owns. */
  ownedConnections(organizationId: number): Promise<ConnectorRecord[]>;
  /**
   * Whether the person's chats in the project may use its shared
   * connections (CAN-6247): the shared connections use rule.
   */
  canUseSharedConnections(
    userId: number,
    projectExternalId: string,
  ): Promise<boolean>;
}

export type CapabilitySetupErrorCode =
  | 'notFound'
  | 'permissionDenied'
  | 'revisionConflict'
  | 'invalidItem';

export class CapabilitySetupError extends Error {
  constructor(
    readonly code: CapabilitySetupErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CapabilitySetupError';
  }
}

const notFound = (what: string) =>
  new CapabilitySetupError('notFound', `The ${what} was not found.`);

const EMPTY_SETUP: StoredProjectCapabilitySetup = {
  version: 1,
  added: [],
  removed: [],
  dismissedRecommendations: [],
};

function storedDefaults(items: unknown): CapabilitySetupItemRef[] {
  const parsed = StoredOrganizationCapabilityDefaultsSchema.safeParse(items);
  return parsed.success ? parsed.data : [];
}

function storedConnectorDefaults(
  items: unknown,
): CapabilitySetupConnectorRef[] {
  const parsed = StoredOrganizationConnectorDefaultsSchema.safeParse(items);
  return parsed.success ? parsed.data : [];
}

function storedSetup(setup: unknown): StoredProjectCapabilitySetup {
  if (setup === null || setup === undefined) return EMPTY_SETUP;
  const parsed = StoredProjectCapabilitySetupSchema.safeParse(setup);
  return parsed.success ? parsed.data : EMPTY_SETUP;
}

const isOrganizationItem = (
  ref: CapabilitySetupItemRef,
): ref is Extract<CapabilitySetupItemRef, { kind: OrganizationItemKind }> =>
  ref.kind !== 'marketplacePlugin';

const recordKey = (record: { kind: string; id: string }) =>
  `${record.kind}:${record.id}`;

function marketplacePluginName(
  ref: Extract<CapabilitySetupItemRef, { kind: 'marketplacePlugin' }>,
): string {
  return ref.ref.type === 'skill' ? ref.ref.skill_name : ref.ref.plugin_name;
}

/** Each ref as a reader sees it, with its record's name and availability. */
async function describe(
  store: CapabilitySetupStore,
  organizationId: number,
  refs: readonly CapabilitySetupItemRef[],
): Promise<CapabilitySetupItem[]> {
  const records = new Map(
    (await store.items(refs.filter(isOrganizationItem))).map((record) => [
      recordKey(record),
      record,
    ]),
  );
  return refs.map((ref): CapabilitySetupItem => {
    if (!isOrganizationItem(ref))
      return {
        ref,
        name: clip(
          marketplacePluginName(ref),
          CAPABILITY_SETUP_NAME_MAX_LENGTH,
        ),
        description: null,
        available: true,
      };
    const record = records.get(recordKey(ref));
    // An item that left the organization (or was deleted) keeps only its
    // ref: its current name and description are no longer this
    // organization's to show.
    if (record?.ownerOrganizationId !== organizationId)
      return { ref, name: ref.id, description: null, available: false };
    return { ...shown(record), ref, available: true };
  });
}

/**
 * Clips `text` to `max` UTF-16 code units, the length the protocol schema
 * checks, never splitting a surrogate pair.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const point of text) {
    if (out.length + point.length > max) break;
    out += point;
  }
  return out;
}

/** A record's name and description within the protocol's limits. */
function shown(record: OrganizationItemRecord): {
  name: string;
  description: string | null;
} {
  return {
    name: clip(record.name, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    description:
      record.description === null
        ? null
        : clip(record.description, CAPABILITY_SETUP_DESCRIPTION_MAX_LENGTH),
  };
}

/**
 * Refuses unless every organization item is the organization's own today.
 * Marketplace plugins pass only where `allowMarketplace` (a project's
 * additions).
 */
async function assertOwnedItems(
  store: CapabilitySetupStore,
  organizationId: number,
  refs: readonly CapabilitySetupItemRef[],
  allowMarketplace: boolean,
): Promise<void> {
  const organizationRefs = refs.filter(isOrganizationItem);
  if (!allowMarketplace && organizationRefs.length !== refs.length)
    throw new CapabilitySetupError(
      'invalidItem',
      'Only the organization’s own items can be organization defaults.',
    );
  const owned = new Set(
    (await store.items(organizationRefs))
      .filter((record) => record.ownerOrganizationId === organizationId)
      .map(recordKey),
  );
  const missing = organizationRefs.find((ref) => !owned.has(recordKey(ref)));
  if (missing)
    throw new CapabilitySetupError(
      'invalidItem',
      `The ${missing.kind} ${missing.id} is not the organization’s.`,
    );
}

/** Each connection ref as a reader sees it. */
async function describeConnectors(
  store: CapabilitySetupStore,
  organizationId: number,
  refs: readonly CapabilitySetupConnectorRef[],
): Promise<CapabilitySetupConnectorItem[]> {
  if (refs.length === 0) return [];
  const records = new Map(
    (await store.connections(refs.map((ref) => ref.id))).map((record) => [
      record.id,
      record,
    ]),
  );
  return refs.map((ref): CapabilitySetupConnectorItem => {
    const record = records.get(ref.id);
    // A connection that is gone or not this organization's shows only its
    // id: its name and server are no longer this organization's to show.
    if (record?.ownerOrganizationId !== organizationId)
      return {
        ref,
        name: ref.id,
        serverKey: '',
        identityKind: 'user',
        status: 'disconnected',
        available: false,
      };
    return { ...connectorShown(record), ref, available: true };
  });
}

function connectorShown(record: ConnectorRecord): {
  name: string;
  serverKey: string;
  configId: string;
  identityKind: ConnectorRecord['identityKind'];
  status: ConnectorRecord['status'];
} {
  return {
    name: clip(record.name, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    serverKey: clip(record.serverKey, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    configId: clip(record.configId, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    identityKind: record.identityKind,
    status: record.status,
  };
}

function connectorCandidates(
  records: readonly ConnectorRecord[],
): CapabilitySetupConnectorItem[] {
  return records.slice(0, CAPABILITY_SETUP_ITEM_LIMIT * 4).map((record) => ({
    ...connectorShown(record),
    ref: { kind: 'connector', id: record.id },
    available: true,
  }));
}

/** Refuses unless every connection is the organization's own today. */
async function assertOwnedConnectors(
  store: CapabilitySetupStore,
  organizationId: number,
  refs: readonly CapabilitySetupConnectorRef[],
): Promise<void> {
  if (refs.length === 0) return;
  const owned = new Set(
    (await store.connections(refs.map((ref) => ref.id)))
      .filter((record) => record.ownerOrganizationId === organizationId)
      .map((record) => record.id),
  );
  const missing = refs.find((ref) => !owned.has(ref.id));
  if (missing)
    throw new CapabilitySetupError(
      'invalidItem',
      `The connection ${missing.id} is not the organization’s.`,
    );
}

/** A comparable form of a connector setup: order and duplicates ignored. */
function connectorSetupKey(
  setup: StoredProjectConnectorSetup | undefined,
): string {
  const ids = (refs: readonly CapabilitySetupConnectorRef[] | undefined) =>
    [...new Set((refs ?? []).map((ref) => ref.id))].sort();
  const limits = Object.entries(setup?.limits ?? {})
    .map(([id, tools]) => [id, [...new Set(tools)].sort()] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify([ids(setup?.added), ids(setup?.removed), limits]);
}

const conflict = (what: string) =>
  new CapabilitySetupError(
    'revisionConflict',
    `The ${what} changed. Read it again.`,
  );

async function organizationForMember(
  store: CapabilitySetupStore,
  userId: number,
  organizationExternalId: string,
) {
  const organization = await store.organization(organizationExternalId);
  const role = organization ? await store.role(organization.id, userId) : null;
  if (!organization || role === null) throw notFound('organization');
  return { organization, canEdit: role === 'OWNER' || role === 'ADMIN' };
}

/**
 * The organization's defaults a chat may load (CAN-6237): its stored items
 * in order, without any that left the organization or were deleted, and the
 * revision they were read at. Null when the organization has never set
 * defaults. Members' cloud chats read this with no caller check of their own:
 * which items are the organization's is decided here, as the settings read
 * decides it, and whether a member may load each one stays with the bundle
 * producer's visibility rules.
 */
export async function organizationDefaultsInUse(
  store: CapabilitySetupStore,
  organizationId: number,
): Promise<{
  readonly items: CapabilitySetupItemRef[];
  readonly revision: number;
} | null> {
  const stored = await store.readDefaults(organizationId);
  // The first write creates the row at revision 1 (`writeDefaults`).
  if (stored.revision === 0) return null;
  const refs = storedDefaults(stored.items);
  const items =
    refs.length === 0
      ? []
      : (await describe(store, organizationId, refs))
          .filter((item) => item.available)
          .map((item) => item.ref);
  return { items, revision: stored.revision };
}

/**
 * The connections a project's members may use now (CAN-6246), with the
 * project's tool limit for each: `added ∪ (default connections − removed)`.
 * No caller check: the shared connections service decides who may use them,
 * and loads only those still the organization's.
 */
export async function projectConnectorsInUse(
  store: CapabilitySetupStore,
  project: {
    readonly trackedWorkspaceId: number;
    readonly organizationId: number;
  },
): Promise<ResolvedProjectConnector[]> {
  const [stored, defaults] = await Promise.all([
    store.readProjectSetup(project.trackedWorkspaceId),
    store.readDefaults(project.organizationId),
  ]);
  return resolveProjectConnectorSet({
    organizationDefaults: storedConnectorDefaults(defaults.connectorItems),
    setup: storedSetup(stored.setup).connectors,
  });
}

export async function getOrganizationCapabilityDefaults(
  store: CapabilitySetupStore,
  userId: number,
  organizationExternalId: string,
): Promise<CatalogOrganizationDefaultsGetResult> {
  const { organization, canEdit } = await organizationForMember(
    store,
    userId,
    organizationExternalId,
  );
  const [stored, owned, ownedConnections] = await Promise.all([
    store.readDefaults(organization.id),
    store.ownedItems(organization.id),
    store.ownedConnections(organization.id),
  ]);
  return {
    organizationId: organization.externalId,
    revision: stored.revision,
    items: await describe(store, organization.id, storedDefaults(stored.items)),
    candidates: owned.slice(0, CAPABILITY_SETUP_ITEM_LIMIT * 4).map(
      (record): CapabilitySetupItem => ({
        ...shown(record),
        ref: { kind: record.kind, id: record.id },
        available: true,
      }),
    ),
    canEdit,
    connectors: {
      items: await describeConnectors(
        store,
        organization.id,
        storedConnectorDefaults(stored.connectorItems),
      ),
      candidates: connectorCandidates(ownedConnections),
    },
  };
}

export async function updateOrganizationCapabilityDefaults(
  store: CapabilitySetupStore,
  userId: number,
  input: {
    readonly organizationId: string;
    readonly expectedRevision: number;
    readonly items: readonly CapabilitySetupItemRef[];
    /** Absent leaves the default connections unchanged. */
    readonly connectors?: readonly CapabilitySetupConnectorRef[];
  },
) {
  const { organization, canEdit } = await organizationForMember(
    store,
    userId,
    input.organizationId,
  );
  if (!canEdit)
    throw new CapabilitySetupError(
      'permissionDenied',
      'Only organization owners and admins change organization defaults.',
    );
  const items = uniqueCapabilitySetupItemRefs(input.items);
  await assertOwnedItems(store, organization.id, items, false);
  let connectorItems: CapabilitySetupConnectorRef[];
  if (input.connectors === undefined) {
    // A writer from before connectors leaves them as they are. The kept list
    // is the one at the revision the caller read, or the write is refused.
    const stored = await store.readDefaults(organization.id);
    if (stored.revision !== input.expectedRevision)
      throw new CapabilitySetupError(
        'revisionConflict',
        'The organization defaults changed. Read them again.',
      );
    connectorItems = storedConnectorDefaults(stored.connectorItems);
  } else {
    connectorItems = uniqueConnectorRefs(input.connectors);
    await assertOwnedConnectors(store, organization.id, connectorItems);
  }
  const written = await store.writeDefaults(
    organization.id,
    { items, connectorItems },
    input.expectedRevision,
    userId,
  );
  if (!written.ok)
    throw new CapabilitySetupError(
      'revisionConflict',
      'The organization defaults changed. Read them again.',
    );
  return {
    organizationId: organization.externalId,
    revision: written.revision,
    items: await describe(store, organization.id, items),
    connectors: {
      items: await describeConnectors(store, organization.id, connectorItems),
    },
  };
}

async function projectForReader(
  store: CapabilitySetupStore,
  userId: number,
  projectExternalId: string,
): Promise<CapabilitySetupProjectAccess> {
  const access = await store.projectAccess(userId, projectExternalId);
  if (!access || !(access.canRead || access.canEdit)) throw notFound('project');
  return access;
}

/**
 * Whether the caller may change a project's shared connections: an
 * organization owner or admin who may administer the project. Administering
 * alone is not enough, because the member who created a member project
 * administers it too, and a shared connection acts with the organization's
 * credentials (spec NFR-1: only organization owners and admins bind them
 * until a project role exists).
 */
async function canManageProjectConnectors(
  store: CapabilitySetupStore,
  access: CapabilitySetupProjectAccess,
  userId: number,
): Promise<boolean> {
  if (!access.canEdit) return false;
  const role = await store.role(access.organization.id, userId);
  return role === 'OWNER' || role === 'ADMIN';
}

async function projectSetupResult(
  store: CapabilitySetupStore,
  access: CapabilitySetupProjectAccess,
  userId: number,
): Promise<CatalogProjectSetupGetResult> {
  const both = (reader: CapabilitySetupStore) =>
    Promise.all([
      reader.readProjectSetup(access.trackedWorkspaceId),
      reader.readDefaults(access.organization.id),
    ]);
  const [stored, defaults] = store.snapshot
    ? await store.snapshot(both)
    : await both(store);
  const setup = storedSetup(stored.setup);
  const organizationDefaults = storedDefaults(defaults.items);
  const effective = resolveProjectCapabilitySet({
    organizationDefaults,
    added: setup.added,
    removed: setup.removed,
  });
  const described = new Map(
    (
      await describe(store, access.organization.id, [
        ...organizationDefaults,
        ...setup.added,
      ])
    ).map((item) => [capabilitySetupItemKey(item.ref), item]),
  );
  const view = (ref: CapabilitySetupItemRef): CapabilitySetupItem =>
    described.get(capabilitySetupItemKey(ref)) ?? {
      ref,
      name: isOrganizationItem(ref) ? ref.id : marketplacePluginName(ref),
      description: null,
      available: false,
    };
  const [canManage, canUse] = await Promise.all([
    canManageProjectConnectors(store, access, userId),
    store.canUseSharedConnections(userId, access.projectExternalId),
  ]);
  const connectors = {
    ...(await projectConnectorSetup(
      store,
      access,
      canManage,
      storedConnectorDefaults(defaults.connectorItems),
      setup.connectors,
    )),
    canUse,
  };
  return {
    projectId: access.projectExternalId,
    organizationId: access.organization.externalId,
    revision: stored.revision,
    organizationDefaultsRevision: defaults.revision,
    organizationDefaults: organizationDefaults.map(view),
    added: setup.added.map(view),
    removed: setup.removed,
    dismissedRecommendations: setup.dismissedRecommendations,
    effective: effective.map(({ ref, source }) => ({
      item: view(ref),
      source,
    })),
    canEdit: access.canEdit,
    connectors,
  };
}

/** A project's connections as a reader sees them (CAN-6246). */
async function projectConnectorSetup(
  store: CapabilitySetupStore,
  access: CapabilitySetupProjectAccess,
  canEdit: boolean,
  organizationDefaults: readonly CapabilitySetupConnectorRef[],
  setup: StoredProjectConnectorSetup | undefined,
): Promise<CatalogProjectConnectorSetup> {
  const organizationId = access.organization.id;
  const added = setup?.added ?? [];
  const [described, owned] = await Promise.all([
    describeConnectors(store, organizationId, [
      ...organizationDefaults,
      ...added,
    ]),
    canEdit ? store.ownedConnections(organizationId) : Promise.resolve([]),
  ]);
  const byId = new Map(described.map((item) => [item.ref.id, item]));
  const view = (ref: CapabilitySetupConnectorRef) =>
    byId.get(ref.id) ?? {
      ref,
      name: ref.id,
      serverKey: '',
      identityKind: 'user' as const,
      status: 'disconnected' as const,
      available: false,
    };
  return {
    organizationDefaults: organizationDefaults.map(view),
    added: added.map(view),
    removed: setup?.removed ?? [],
    limits: setup?.limits ?? {},
    effective: resolveProjectConnectorSet({ organizationDefaults, setup }).map(
      ({ ref, source, limit }) => ({ item: view(ref), source, limit }),
    ),
    candidates: connectorCandidates(owned),
    canEdit,
  };
}

export async function getProjectCapabilitySetup(
  store: CapabilitySetupStore,
  userId: number,
  projectExternalId: string,
): Promise<CatalogProjectSetupGetResult> {
  return projectSetupResult(
    store,
    await projectForReader(store, userId, projectExternalId),
    userId,
  );
}

export async function updateProjectCapabilitySetup(
  store: CapabilitySetupStore,
  userId: number,
  input: {
    readonly projectId: string;
    readonly expectedRevision: number;
    readonly added: readonly CapabilitySetupItemRef[];
    readonly removed: readonly CapabilitySetupItemRef[];
    readonly dismissedRecommendations: readonly string[];
    /** Absent leaves the project's connections unchanged. */
    readonly connectors?: StoredProjectConnectorSetup;
  },
): Promise<CatalogProjectSetupGetResult> {
  const access = await projectForReader(store, userId, input.projectId);
  if (!access.canEdit)
    throw new CapabilitySetupError(
      'permissionDenied',
      'Only someone who may administer the project changes its setup.',
    );
  const added = uniqueCapabilitySetupItemRefs(input.added);
  await assertOwnedItems(store, access.organization.id, added, true);
  const connectors = await projectConnectorsToWrite(
    store,
    access,
    userId,
    input,
  );
  const setup: StoredProjectCapabilitySetup = {
    version: 1,
    added,
    removed: uniqueCapabilitySetupItemRefs(input.removed),
    dismissedRecommendations: [...new Set(input.dismissedRecommendations)],
    ...(connectors === undefined ? {} : { connectors }),
  };
  const written = await store.writeProjectSetup(
    access.trackedWorkspaceId,
    setup,
    input.expectedRevision,
  );
  if (!written.ok) throw conflict('project setup');
  return projectSetupResult(store, access, userId);
}

/**
 * The connections a project setup write stores. Without `connectors` in the
 * request (a writer from before them) the stored ones are kept, as read at
 * the caller's revision. With them, added connections must be the
 * organization's, and a limit may only name a connection the project then
 * uses, with each tool once.
 */
async function projectConnectorsToWrite(
  store: CapabilitySetupStore,
  access: CapabilitySetupProjectAccess,
  userId: number,
  input: {
    readonly expectedRevision: number;
    readonly connectors?: StoredProjectConnectorSetup;
  },
): Promise<StoredProjectConnectorSetup | undefined> {
  const stored = await store.readProjectSetup(access.trackedWorkspaceId);
  if (stored.revision !== input.expectedRevision)
    throw conflict('project setup');
  const current = storedSetup(stored.setup).connectors;
  if (input.connectors === undefined) return current;
  // Resending the stored connections unchanged is not a change, so an editor
  // who may change the other items but not connections can still save.
  if (
    connectorSetupKey(input.connectors) !== connectorSetupKey(current) &&
    !(await canManageProjectConnectors(store, access, userId))
  )
    throw new CapabilitySetupError(
      'permissionDenied',
      'Only organization owners and admins change a project’s shared connections.',
    );
  const added = uniqueConnectorRefs(input.connectors.added);
  await assertOwnedConnectors(store, access.organization.id, added);
  const removed = uniqueConnectorRefs(input.connectors.removed);
  const defaults = await store.readDefaults(access.organization.id);
  const inUse = new Set(
    resolveProjectConnectorSet({
      organizationDefaults: storedConnectorDefaults(defaults.connectorItems),
      setup: { added, removed, limits: {} },
    }).map(({ ref }) => ref.id),
  );
  const limits: Record<string, string[]> = {};
  for (const [id, tools] of Object.entries(input.connectors.limits)) {
    if (!inUse.has(id))
      throw new CapabilitySetupError(
        'invalidItem',
        `The connection ${id} is not used in this project, so it takes no limit.`,
      );
    limits[id] = [...new Set(tools)];
  }
  return { added, removed, limits };
}
