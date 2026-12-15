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
  RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT,
  type CatalogRecommendedConnectorCandidatesParams,
  type CatalogRecommendedConnectorCandidatesResult,
  CapabilitySetupRecommendedConnectorRefSchema,
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH,
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH,
  StoredOrganizationRecommendedConnectorsSchema,
  StoredProjectRecommendedConnectorSetupSchema,
  uniqueRecommendedConnectorRefs,
  resolveProjectRecommendedConnectorSet,
  type CapabilitySetupRecommendedConnectorRef,
  type CapabilitySetupRecommendedConnectorItem,
  type StoredProjectRecommendedConnectorSetup,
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
  type CatalogSuggestedBotsHideResult,
  type CatalogProjectConnectorSetup,
  type CatalogProjectSetupGetResult,
  type ResolvedProjectConnector,
  type StoredProjectCapabilitySetup,
  type StoredProjectConnectorSetup,
  CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT,
  CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT,
  CatalogOrganizationDefaultsUpdateResultSchema,
  type CapabilitySetupSuggestedBotRef,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  describeSuggestedBots,
  storedSuggestedBots,
  suggestedBotItem,
  suggestedBotsBlock,
  uniqueSuggestedBotRefs,
  staleSuggestedBots,
} from './suggested-bots';

export type OrganizationItemKind = 'skill' | 'plugin' | 'agent' | 'pipeline';

/** A Bot shared with the whole organization (CAN-9817), as the store finds it. */
export interface OrganizationBotRecord {
  /** The shared Bot's external id. */
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly contentHash: string;
  /** The Bot's current share version (rule S). */
  readonly shareVersion: number;
}

/**
 * Whose Bot read it is (CAN-9817, rule K). The store joins this caller's
 * membership row in the read's own statement, so a membership revoked after
 * an earlier role check returns no Bot; `editor` asks for an owner or admin.
 */
export interface OrganizationBotViewer {
  readonly userId: number;
  readonly editor?: boolean;
}

/** An organization-ownable item as the store finds it. */
export interface OrganizationItemRecord {
  readonly kind: OrganizationItemKind;
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** The internal id of the owning organization, or null when not one. */
  readonly ownerOrganizationId: number | null;
  /** Who shared this item with the organization (display name in this org), or null. */
  readonly sharedByName?: string | null;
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
  /** Who signed this connection in (display name in this org), or null. */
  readonly connectedByName?: string | null;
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

export interface RecommendedCatalogServer {
  readonly key: string;
  readonly name: string;
  readonly logoUrl: string | null;
  readonly desktopOnly: boolean;
  readonly available: boolean;
}

export interface RecommendedConnectorCandidatesStore extends Pick<
  CapabilitySetupStore,
  'organization' | 'role' | 'projectAccess'
> {
  listCatalogServers(brandId: string): Promise<RecommendedCatalogServer[]>;
}

export class RecommendedConnectorCandidatesError extends Error {
  constructor(
    readonly code: 'notEditor' | 'invalidCursor',
    message: string,
  ) {
    super(message);
    this.name = 'RecommendedConnectorCandidatesError';
  }
}

export interface CapabilitySetupStore {
  catalogServers(
    brandId: string,
    keys: readonly string[],
  ): Promise<RecommendedCatalogServer[]>;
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
  /**
   * The caller's role, read with its membership row held (`FOR SHARE`) for
   * the rest of the write's transaction (CAN-9817, rule L): a demotion waits
   * for the write to commit, and one that committed first is what this reads.
   */
  lockRole(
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
    readonly recommendedConnectorItems: unknown;
    /** The suggested Bots (CAN-9817); absent reads as none. */
    readonly suggestedBotItems?: unknown;
    readonly revision: number;
  }>;
  /**
   * Bots shared with the whole organization now, newest first: those `refs`
   * name, each only at its share version (rule S), or without `refs` the
   * candidates an admin may suggest. None unless `viewer` is a member (an
   * owner or admin for `editor`) when it reads (rule K). One statement.
   */
  organizationBots(
    organizationId: number,
    viewer: OrganizationBotViewer,
    refs?: readonly CapabilitySetupSuggestedBotRef[],
  ): Promise<OrganizationBotRecord[]>;
  /**
   * The Bots among `botIds` (external ids) `userId` hid among
   * `organizationId`'s suggestions (CAN-9818); others are left out.
   */
  suggestedBotHides(
    userId: number,
    organizationId: number,
    botIds: readonly string[],
  ): Promise<string[]>;
  /**
   * Sets or clears `userId`'s hide of one suggested Bot. Setting it twice
   * keeps one (unique key); an id no Bot has sets nothing.
   */
  setSuggestedBotHide(
    userId: number,
    organizationId: number,
    botId: string,
    hidden: boolean,
  ): Promise<void>;
  writeDefaults(
    organizationId: number,
    defaults: {
      readonly items: readonly CapabilitySetupItemRef[];
      readonly connectorItems: readonly CapabilitySetupConnectorRef[];
      readonly recommendedConnectorItems: readonly CapabilitySetupRecommendedConnectorRef[];
      readonly suggestedBotItems: readonly CapabilitySetupSuggestedBotRef[];
    },
    expectedRevision: number,
    userId: number,
  ): Promise<CompareAndSetResult>;
  readProjectSetup(trackedWorkspaceId: number): Promise<{
    readonly setup: unknown;
    readonly recommendedConnectorSetup: unknown;
    readonly revision: number;
  }>;
  writeProjectSetup(
    trackedWorkspaceId: number,
    setup: StoredProjectCapabilitySetup,
    expectedRevision: number,
    recommendedConnectorSetup: StoredProjectRecommendedConnectorSetup,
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

/**
 * A project setup's item list as stored (CAN-10044): de-duplicated, and
 * refused when a marketplace plugin names a commit. Released desktops read
 * the setup with a schema that refuses a pin, so a stored one would fail
 * their whole organization layer read. Checked before de-duplication, whose
 * key ignores the pin.
 */
function storedSetupItemRefs(
  refs: readonly CapabilitySetupItemRef[],
): CapabilitySetupItemRef[] {
  if (
    refs.some(
      (ref) =>
        ref.kind === 'marketplacePlugin' &&
        (ref.ref.type === 'plugin' || ref.ref.type === 'claude_plugin') &&
        ref.ref.revision !== undefined,
    )
  )
    throw new CapabilitySetupError(
      'invalidItem',
      'A project’s setup can’t pin a plugin to a commit.',
    );
  return uniqueCapabilitySetupItemRefs(refs);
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

/**
 * Each ref as a reader sees it, with its record's name and availability.
 * Mutation outcomes pass `includeAttribution: false` so persisted idempotency
 * records never retain a user's display name after account deletion.
 */
async function describe(
  store: CapabilitySetupStore,
  organizationId: number,
  refs: readonly CapabilitySetupItemRef[],
  includeAttribution = true,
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
        ...(includeAttribution ? { sharedBy: null } : {}),
        available: true,
      };
    const record = records.get(recordKey(ref));
    // An item that left the organization (or was deleted) keeps only its
    // ref: its current name and description are no longer this
    // organization's to show.
    if (record?.ownerOrganizationId !== organizationId)
      return {
        ref,
        name: ref.id,
        description: null,
        ...(includeAttribution ? { sharedBy: null } : {}),
        available: false,
      };
    return { ...shown(record, includeAttribution), ref, available: true };
  });
}

/**
 * Clips `text` to `max` UTF-16 code units, the length the protocol schema
 * checks, never splitting a surrogate pair.
 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const point of text) {
    if (out.length + point.length > max) break;
    out += point;
  }
  return out;
}

function namedPerson(name: string | null | undefined): { name: string } | null {
  const trimmed = name?.trim() ?? '';
  return trimmed === ''
    ? null
    : { name: clip(trimmed, CAPABILITY_SETUP_NAME_MAX_LENGTH) };
}

/** A record's name, description and optional sharer within the protocol's limits. */
function shown(
  record: OrganizationItemRecord,
  includeAttribution = true,
): {
  name: string;
  description: string | null;
  sharedBy?: { name: string } | null;
} {
  return {
    name: clip(record.name, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    description:
      record.description === null
        ? null
        : clip(record.description, CAPABILITY_SETUP_DESCRIPTION_MAX_LENGTH),
    ...(includeAttribution
      ? { sharedBy: namedPerson(record.sharedByName) }
      : {}),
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
  includeAttribution = true,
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
        ...(includeAttribution ? { connectedBy: null } : {}),
        available: false,
      };
    return {
      ...connectorShown(record, includeAttribution),
      ref,
      available: true,
    };
  });
}

function connectorShown(
  record: ConnectorRecord,
  includeAttribution = true,
): {
  name: string;
  serverKey: string;
  configId: string;
  identityKind: ConnectorRecord['identityKind'];
  status: ConnectorRecord['status'];
  connectedBy?: { name: string } | null;
} {
  return {
    name: clip(record.name, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    serverKey: clip(record.serverKey, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    configId: clip(record.configId, CAPABILITY_SETUP_NAME_MAX_LENGTH),
    identityKind: record.identityKind,
    status: record.status,
    ...(includeAttribution
      ? { connectedBy: namedPerson(record.connectedByName) }
      : {}),
  };
}

function connectorCandidates(
  records: readonly ConnectorRecord[],
  includeAttribution = true,
): CapabilitySetupConnectorItem[] {
  return records.slice(0, CAPABILITY_SETUP_ITEM_LIMIT * 4).map((record) => ({
    ...connectorShown(record, includeAttribution),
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
  store: Pick<CapabilitySetupStore, 'organization' | 'role'>,
  userId: number,
  organizationExternalId: string,
): Promise<{ organization: CapabilitySetupOrganization; canEdit: boolean }> {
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
 * What a keyed defaults update stores for its retries (CAN-9817, rule R′):
 * the result without the suggested Bots. The stored answer replays for a day,
 * and a server from before this change replays it as it is without checking
 * membership again, so it names no Bot at all;
 * `organizationDefaultsUpdateResult` reads the Bots live for each answer.
 */
export const OrganizationDefaultsUpdateReceiptSchema =
  CatalogOrganizationDefaultsUpdateResultSchema.omit({
    suggestedBots: true,
  }).extend({
    /**
     * Only in a receipt an earlier build of this change stored; parsed so it
     * still replays, and never echoed.
     */
    suggestedBotIds: z
      .array(z.string().uuid())
      .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT)
      .optional(),
  });
export type OrganizationDefaultsUpdateReceipt = z.output<
  typeof OrganizationDefaultsUpdateReceiptSchema
>;

/**
 * A defaults update's answer from its receipt, whether the write just ran or
 * a retry replays it (CAN-9817). The suggested Bots come from a live read of
 * the defaults, only while they are still at the receipt's revision (the
 * block answers for that revision), and only Bots still shared with the
 * organization at each ref's share version (rule S), read in one statement
 * with the caller's membership (rule K).
 * A caller who left gets the write's revision and no suggested Bots block.
 */
export async function organizationDefaultsUpdateResult(
  store: Pick<
    CapabilitySetupStore,
    'organization' | 'role' | 'readDefaults' | 'organizationBots'
  >,
  userId: number,
  receipt: OrganizationDefaultsUpdateReceipt,
): Promise<z.output<typeof CatalogOrganizationDefaultsUpdateResultSchema>> {
  // An earlier build's receipt may name Bots; the answer never echoes them.
  const result = { ...receipt };
  delete result.suggestedBotIds;
  const organization = await store.organization(result.organizationId);
  const role = organization ? await store.role(organization.id, userId) : null;
  if (!organization || role === null) return result;
  const stored = await store.readDefaults(organization.id);
  if (stored.revision !== result.revision) return result;
  return {
    ...result,
    suggestedBots: suggestedBotsBlock(
      await describeSuggestedBots(
        store,
        organization.id,
        { userId },
        storedSuggestedBots(stored.suggestedBotItems),
      ),
    ),
  };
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
  brandId: string,
): Promise<CatalogOrganizationDefaultsGetResult> {
  const { organization, canEdit } = await organizationForMember(
    store,
    userId,
    organizationExternalId,
  );
  const [stored, owned, ownedConnections, sharedBots] = await Promise.all([
    store.readDefaults(organization.id),
    store.ownedItems(organization.id),
    store.ownedConnections(organization.id),
    canEdit
      ? store.organizationBots(organization.id, { userId, editor: true })
      : Promise.resolve<OrganizationBotRecord[]>([]),
  ]);
  const suggested = await describeSuggestedBots(
    store,
    organization.id,
    { userId },
    storedSuggestedBots(stored.suggestedBotItems),
  );
  return {
    organizationId: organization.externalId,
    revision: stored.revision,
    suggestedBots: suggestedBotsBlock(
      suggested,
      sharedBots
        .slice(0, CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT)
        .map(suggestedBotItem),
      // Rule R (CAN-9818): only the reader's own hides of Bots listed now.
      await store.suggestedBotHides(
        userId,
        organization.id,
        suggested.map((item) => item.ref.botId),
      ),
    ),
    items: await describe(store, organization.id, storedDefaults(stored.items)),
    candidates: owned.slice(0, CAPABILITY_SETUP_ITEM_LIMIT * 4).map(
      (record): CapabilitySetupItem => ({
        ...shown(record),
        ref: { kind: record.kind, id: record.id },
        available: true,
      }),
    ),
    canEdit,
    recommendedConnectors: {
      items: await describeRecommendations(
        store,
        brandId,
        storedRecommendations(stored.recommendedConnectorItems),
      ),
    },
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

/**
 * Sets or clears the caller's own Hide of one suggested Bot (CAN-9818).
 * Setting it needs the caller to be a member and the Bot to be suggested to
 * them now (rule W); clearing touches only the caller's own row, so it always
 * succeeds. The refusal never repeats the request.
 */
export async function hideSuggestedBot(
  store: CapabilitySetupStore,
  userId: number,
  params: {
    readonly organizationId: string;
    readonly botId: string;
    readonly hidden: boolean;
  },
): Promise<CatalogSuggestedBotsHideResult> {
  const botId = params.botId.toLowerCase();
  const answer = {
    organizationId: params.organizationId,
    botId,
    hidden: params.hidden,
  };
  if (!params.hidden) {
    const organization = await store.organization(params.organizationId);
    if (organization)
      await store.setSuggestedBotHide(userId, organization.id, botId, false);
    return answer;
  }
  const { organization } = await organizationForMember(
    store,
    userId,
    params.organizationId,
  );
  const stored = await store.readDefaults(organization.id);
  const suggested = await describeSuggestedBots(
    store,
    organization.id,
    { userId },
    storedSuggestedBots(stored.suggestedBotItems),
  );
  if (!suggested.some((item) => item.ref.botId === botId))
    throw notFound('suggested Bot');
  await store.setSuggestedBotHide(userId, organization.id, botId, true);
  return answer;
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
    readonly recommendedConnectors?: readonly CapabilitySetupRecommendedConnectorRef[];
    /** Absent leaves the suggested Bots unchanged (CAN-9817). */
    readonly suggestedBots?: readonly CapabilitySetupSuggestedBotRef[];
  },
  brandId: string,
) {
  const editor = async () => {
    const member = await organizationForMember(
      store,
      userId,
      input.organizationId,
    );
    if (!member.canEdit)
      throw new CapabilitySetupError(
        'permissionDenied',
        'Only organization owners and admins change organization defaults.',
      );
    return member.organization;
  };
  const { id: lockedOrganizationId } = await editor();
  // Rule L (CAN-9817): the role that authorizes the write is read with the
  // membership row held until the write commits, so a demotion cannot commit
  // between this check and the write.
  const heldRole = await store.lockRole(lockedOrganizationId, userId);
  if (heldRole !== 'OWNER' && heldRole !== 'ADMIN')
    throw new CapabilitySetupError(
      'permissionDenied',
      'Only organization owners and admins change organization defaults.',
    );
  const organization = await editor();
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
  const previous = await store.readDefaults(organization.id);
  if (previous.revision !== input.expectedRevision)
    throw conflict('organization defaults');
  const currentRecommendations = storedRecommendations(
    previous.recommendedConnectorItems,
  );
  const recommendedConnectorItems =
    input.recommendedConnectors === undefined
      ? currentRecommendations
      : uniqueRecommendedConnectorRefs(input.recommendedConnectors);
  await assertNewRecommendations(
    store,
    brandId,
    recommendedConnectorItems,
    currentRecommendations,
  );
  // Rule S: a writer without the block keeps the stored suggestions as they
  // are; a ref whose share changed since is inert, never served. An admin's
  // list must name every Bot at its current share version, read with the
  // editor's held membership, so a stale page or a ref from before a share
  // stopped or moved cannot turn an old suggestion back on.
  let suggestedBotItems: CapabilitySetupSuggestedBotRef[];
  if (input.suggestedBots === undefined) {
    suggestedBotItems = storedSuggestedBots(previous.suggestedBotItems);
  } else {
    suggestedBotItems = uniqueSuggestedBotRefs(input.suggestedBots);
    const stale = await staleSuggestedBots(
      store,
      organization.id,
      { userId, editor: true },
      suggestedBotItems,
    );
    if (stale.length > 0)
      throw new CapabilitySetupError(
        'invalidItem',
        'Only Bots shared with the whole organization can be suggested. Read the organization defaults again.',
      );
  }
  const written = await store.writeDefaults(
    organization.id,
    { items, connectorItems, recommendedConnectorItems, suggestedBotItems },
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
    recommendedConnectors: {
      items: await describeRecommendations(
        store,
        brandId,
        recommendedConnectorItems,
      ),
    },
    items: await describe(store, organization.id, items, false),
    connectors: {
      items: await describeConnectors(
        store,
        organization.id,
        connectorItems,
        false,
      ),
    },
  };
}

async function projectForReader(
  store: Pick<CapabilitySetupStore, 'projectAccess'>,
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
  brandId: string,
  includeAttribution: boolean,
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
      await describe(
        store,
        access.organization.id,
        [...organizationDefaults, ...setup.added],
        includeAttribution,
      )
    ).map((item) => [capabilitySetupItemKey(item.ref), item]),
  );
  const view = (ref: CapabilitySetupItemRef): CapabilitySetupItem =>
    described.get(capabilitySetupItemKey(ref)) ?? {
      ref,
      name: isOrganizationItem(ref) ? ref.id : marketplacePluginName(ref),
      description: null,
      ...(includeAttribution ? { sharedBy: null } : {}),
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
      includeAttribution,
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
    recommendedConnectors: await projectRecommendations(
      store,
      brandId,
      access.canEdit,
      storedRecommendations(defaults.recommendedConnectorItems),
      storedRecommendationSetup(stored.recommendedConnectorSetup),
    ),
  };
}

/** A project's connections as a reader sees them (CAN-6246). */
async function projectConnectorSetup(
  store: CapabilitySetupStore,
  access: CapabilitySetupProjectAccess,
  canEdit: boolean,
  organizationDefaults: readonly CapabilitySetupConnectorRef[],
  setup: StoredProjectConnectorSetup | undefined,
  includeAttribution: boolean,
): Promise<CatalogProjectConnectorSetup> {
  const organizationId = access.organization.id;
  const added = setup?.added ?? [];
  const [described, owned] = await Promise.all([
    describeConnectors(
      store,
      organizationId,
      [...organizationDefaults, ...added],
      includeAttribution,
    ),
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
      ...(includeAttribution ? { connectedBy: null } : {}),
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
    candidates: connectorCandidates(owned, includeAttribution),
    canEdit,
  };
}

export async function getProjectCapabilitySetup(
  store: CapabilitySetupStore,
  userId: number,
  projectExternalId: string,
  brandId: string,
): Promise<CatalogProjectSetupGetResult> {
  return projectSetupResult(
    store,
    await projectForReader(store, userId, projectExternalId),
    userId,
    brandId,
    true,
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
    readonly recommendedConnectors?: StoredProjectRecommendedConnectorSetup;
  },
  brandId: string,
): Promise<CatalogProjectSetupGetResult> {
  const access = await projectForReader(store, userId, input.projectId);
  if (!access.canEdit)
    throw new CapabilitySetupError(
      'permissionDenied',
      'Only someone who may administer the project changes its setup.',
    );
  const added = storedSetupItemRefs(input.added);
  const removed = storedSetupItemRefs(input.removed);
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
    removed,
    dismissedRecommendations: [...new Set(input.dismissedRecommendations)],
    ...(connectors === undefined ? {} : { connectors }),
  };
  const previous = await store.readProjectSetup(access.trackedWorkspaceId);
  if (previous.revision !== input.expectedRevision)
    throw conflict('project setup');
  const currentRecommendations = storedRecommendationSetup(
    previous.recommendedConnectorSetup,
  );
  const recommendedConnectors =
    input.recommendedConnectors === undefined
      ? currentRecommendations
      : {
          added: uniqueRecommendedConnectorRefs(
            input.recommendedConnectors.added,
          ),
          removed: uniqueRecommendedConnectorRefs(
            input.recommendedConnectors.removed,
          ),
        };
  await assertNewRecommendations(
    store,
    brandId,
    recommendedConnectors.added,
    currentRecommendations.added,
  );
  const written = await store.writeProjectSetup(
    access.trackedWorkspaceId,
    setup,
    input.expectedRevision,
    recommendedConnectors,
  );
  if (!written.ok) throw conflict('project setup');
  return projectSetupResult(store, access, userId, brandId, false);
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

/** Separate storage preserves the strict capabilitySetup JSON for old servers. */
export function storedRecommendations(
  value: unknown,
): CapabilitySetupRecommendedConnectorRef[] {
  const parsed = StoredOrganizationRecommendedConnectorsSchema.safeParse(value);
  return parsed.success ? uniqueRecommendedConnectorRefs(parsed.data) : [];
}

export function storedRecommendationSetup(
  value: unknown,
): StoredProjectRecommendedConnectorSetup {
  const parsed = StoredProjectRecommendedConnectorSetupSchema.safeParse(value);
  return parsed.success
    ? {
        added: uniqueRecommendedConnectorRefs(parsed.data.added),
        removed: uniqueRecommendedConnectorRefs(parsed.data.removed),
      }
    : { added: [], removed: [] };
}

export function recommendationItem(
  ref: CapabilitySetupRecommendedConnectorRef,
  record?: RecommendedCatalogServer,
): CapabilitySetupRecommendedConnectorItem {
  const logoUrl = record?.logoUrl ?? null;
  return {
    ref,
    name: clip(
      record?.name ?? ref.serverKey,
      CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH,
    ),
    // A catalog URL longer than the wire allows (512 UTF-16 code units), or
    // one JSON would escape, is left out rather than failing the result.
    logoUrl:
      logoUrl !== null &&
      logoUrl.length <=
        CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH &&
      JSON.stringify(logoUrl).length === logoUrl.length + 2
        ? logoUrl
        : null,
    desktopOnly: record?.desktopOnly ?? false,
    available: record?.available ?? false,
  };
}

export async function listRecommendedConnectorCandidates(
  store: RecommendedConnectorCandidatesStore,
  userId: number,
  brandId: string,
  params: CatalogRecommendedConnectorCandidatesParams,
): Promise<CatalogRecommendedConnectorCandidatesResult> {
  const { scope, cursor } = params;
  const access =
    scope.kind === 'organization'
      ? await organizationForMember(store, userId, scope.organizationId)
      : await projectForReader(store, userId, scope.projectId);
  if (!access.canEdit)
    throw new RecommendedConnectorCandidatesError(
      'notEditor',
      'Only setup editors can list recommended connector candidates.',
    );

  const offset = cursor === undefined ? 0 : Number(cursor);
  if (
    (cursor !== undefined && !/^(0|[1-9][0-9]*)$/.test(cursor)) ||
    !Number.isSafeInteger(offset)
  )
    throw new RecommendedConnectorCandidatesError(
      'invalidCursor',
      'Invalid recommended connector candidates cursor.',
    );

  const query = params.query?.toLowerCase() ?? '';
  const limit = Math.min(
    params.limit ?? 20,
    RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT,
  );
  const eligible = (await store.listCatalogServers(brandId))
    .filter(
      (record) =>
        record.available &&
        !record.desktopOnly &&
        (record.name.toLowerCase().includes(query) ||
          record.key.toLowerCase().includes(query)) &&
        CapabilitySetupRecommendedConnectorRefSchema.safeParse({
          kind: 'recommendedConnector',
          serverKey: record.key,
        }).success,
    )
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en') ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
  const end = offset + limit;
  return {
    items: eligible
      .slice(offset, end)
      .map((record) =>
        recommendationItem(
          { kind: 'recommendedConnector', serverKey: record.key },
          record,
        ),
      ),
    nextCursor: end < eligible.length ? String(end) : null,
  };
}

async function describeRecommendations(
  store: CapabilitySetupStore,
  brandId: string,
  refs: readonly CapabilitySetupRecommendedConnectorRef[],
) {
  const records = new Map(
    (refs.length
      ? await store.catalogServers(
          brandId,
          refs.map((ref) => ref.serverKey),
        )
      : []
    ).map((record) => [record.key, record]),
  );
  return refs.map((ref) => recommendationItem(ref, records.get(ref.serverKey)));
}

/** Retired refs and removal tombstones are intentionally never revalidated. */
async function assertNewRecommendations(
  store: CapabilitySetupStore,
  brandId: string,
  refs: readonly CapabilitySetupRecommendedConnectorRef[],
  current: readonly CapabilitySetupRecommendedConnectorRef[],
) {
  const existing = new Set(current.map((ref) => ref.serverKey));
  const added = refs.filter((ref) => !existing.has(ref.serverKey));
  if (added.length === 0) return;
  const valid = new Set(
    (
      await store.catalogServers(
        brandId,
        added.map((ref) => ref.serverKey),
      )
    )
      .filter((record) => record.available)
      .map((record) => record.key),
  );
  if (added.some((ref) => !valid.has(ref.serverKey)))
    throw new CapabilitySetupError(
      'invalidItem',
      'The recommended connector is not available for hosted sign-in.',
    );
}

async function projectRecommendations(
  store: CapabilitySetupStore,
  brandId: string,
  canEdit: boolean,
  organizationDefaults: CapabilitySetupRecommendedConnectorRef[],
  setup: StoredProjectRecommendedConnectorSetup,
) {
  const items = await describeRecommendations(store, brandId, [
    ...organizationDefaults,
    ...setup.added,
  ]);
  const byKey = new Map(items.map((item) => [item.ref.serverKey, item]));
  const view = (ref: CapabilitySetupRecommendedConnectorRef) =>
    byKey.get(ref.serverKey) ?? recommendationItem(ref);
  return {
    organizationDefaults: organizationDefaults.map(view),
    added: setup.added.map(view),
    removed: setup.removed,
    effective: resolveProjectRecommendedConnectorSet({
      organizationDefaults,
      setup,
    }).map(({ ref, source }) => ({ ref, source })),
    canEdit,
  };
}

/**
 * What a keyed setup write's idempotency digest covers. A write that carries
 * recommended connectors is validated and described against the request's
 * brand catalog, so its brand is part of the request and a retry under
 * another brand is a different one. Every other write keeps the plain params,
 * as before recommendations existed, so a save committed by an older server
 * still replays on a newer one. `brandId` sits beside the params at the top
 * level, where the idempotency helper strips `_meta`, so trace and deadline
 * metadata never enter the digest and both transports agree.
 */
export function capabilitySetupDigestInput(
  params: Readonly<Record<string, unknown>>,
  brandId: string,
): Readonly<Record<string, unknown>> {
  return params.recommendedConnectors === undefined
    ? params
    : { ...params, brandId };
}
