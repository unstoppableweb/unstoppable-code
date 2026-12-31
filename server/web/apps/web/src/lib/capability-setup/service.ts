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
  IssueTrackerConnectionSchema,
  type IssueTrackerConnection,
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

export interface OrganizationBotRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly contentHash: string;
  readonly shareVersion: number;
}

export interface OrganizationBotViewer {
  readonly userId: number;
  readonly editor?: boolean;
}

export interface OrganizationItemRecord {
  readonly kind: OrganizationItemKind;
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly ownerOrganizationId: number | null;
  readonly sharedByName?: string | null;
}

export interface ConnectorRecord {
  readonly id: string;
  readonly name: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly identityKind: CapabilitySetupConnectorItem['identityKind'];
  readonly status: CapabilitySetupConnectorItem['status'];
  readonly ownerOrganizationId: number | null;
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
  snapshot?<T>(read: (store: CapabilitySetupStore) => Promise<T>): Promise<T>;
  organization(externalId: string): Promise<CapabilitySetupOrganization | null>;
  role(
    organizationId: number,
    userId: number,
  ): Promise<'OWNER' | 'ADMIN' | 'MEMBER' | null>;
  lockRole(
    organizationId: number,
    userId: number,
  ): Promise<'OWNER' | 'ADMIN' | 'MEMBER' | null>;
  projectAccess(
    userId: number,
    projectExternalId: string,
  ): Promise<CapabilitySetupProjectAccess | null>;
  readDefaults(organizationId: number): Promise<{
    readonly items: unknown;
    readonly connectorItems: unknown;
    readonly recommendedConnectorItems: unknown;
    readonly suggestedBotItems?: unknown;
    readonly issueTracker?: unknown;
    readonly revision: number;
  }>;
  organizationBots(
    organizationId: number,
    viewer: OrganizationBotViewer,
    refs?: readonly CapabilitySetupSuggestedBotRef[],
  ): Promise<OrganizationBotRecord[]>;
  suggestedBotHides(
    userId: number,
    organizationId: number,
    botIds: readonly string[],
  ): Promise<string[]>;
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
      readonly issueTracker: IssueTrackerConnection | null | undefined;
    },
    expectedRevision: number,
    userId: number,
  ): Promise<CompareAndSetResult>;
  readProjectSetup(trackedWorkspaceId: number): Promise<{
    readonly setup: unknown;
    readonly recommendedConnectorSetup: unknown;
    readonly issueTracker?: unknown;
    readonly revision: number;
  }>;
  writeProjectSetup(
    trackedWorkspaceId: number,
    setup: StoredProjectCapabilitySetup,
    expectedRevision: number,
    recommendedConnectorSetup: StoredProjectRecommendedConnectorSetup,
    issueTracker: IssueTrackerConnection | null | undefined,
  ): Promise<CompareAndSetResult>;
  items(
    refs: readonly { kind: OrganizationItemKind; id: string }[],
  ): Promise<OrganizationItemRecord[]>;
  ownedItems(organizationId: number): Promise<OrganizationItemRecord[]>;
  connections(ids: readonly string[]): Promise<ConnectorRecord[]>;
  ownedConnections(organizationId: number): Promise<ConnectorRecord[]>;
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

function storedIssueTracker(value: unknown): IssueTrackerConnection | null {
  const parsed = IssueTrackerConnectionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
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

export async function organizationDefaultsInUse(
  store: CapabilitySetupStore,
  organizationId: number,
): Promise<{
  readonly items: CapabilitySetupItemRef[];
  readonly revision: number;
} | null> {
  const stored = await store.readDefaults(organizationId);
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

export const OrganizationDefaultsUpdateReceiptSchema =
  CatalogOrganizationDefaultsUpdateResultSchema.omit({
    suggestedBots: true,
  }).extend({
    suggestedBotIds: z
      .array(z.string().uuid())
      .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT)
      .optional(),
  });
export type OrganizationDefaultsUpdateReceipt = z.output<
  typeof OrganizationDefaultsUpdateReceiptSchema
>;

export async function organizationDefaultsUpdateResult(
  store: Pick<
    CapabilitySetupStore,
    'organization' | 'role' | 'readDefaults' | 'organizationBots'
  >,
  userId: number,
  receipt: OrganizationDefaultsUpdateReceipt,
): Promise<z.output<typeof CatalogOrganizationDefaultsUpdateResultSchema>> {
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
      await store.suggestedBotHides(
        userId,
        organization.id,
        suggested.map((item) => item.ref.botId),
      ),
    ),
    items: await describe(store, organization.id, storedDefaults(stored.items)),
    candidates: owned
      .slice(0, CAPABILITY_SETUP_ITEM_LIMIT * 4)
      .map((record): CapabilitySetupItem => ({
        ...shown(record),
        ref: { kind: record.kind, id: record.id },
        available: true,
      })),
    canEdit,
    issueTracker: storedIssueTracker(stored.issueTracker),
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
    readonly connectors?: readonly CapabilitySetupConnectorRef[];
    readonly recommendedConnectors?: readonly CapabilitySetupRecommendedConnectorRef[];
    readonly suggestedBots?: readonly CapabilitySetupSuggestedBotRef[];
    readonly issueTracker?: IssueTrackerConnection | null;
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
    {
      items,
      connectorItems,
      recommendedConnectorItems,
      suggestedBotItems,
      issueTracker: input.issueTracker,
    },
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
    issueTracker:
      input.issueTracker === undefined
        ? storedIssueTracker(previous.issueTracker)
        : input.issueTracker,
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
    issueTracker: {
      chosen: storedIssueTracker(stored.issueTracker),
      organizationDefault: storedIssueTracker(defaults.issueTracker),
    },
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
    readonly connectors?: StoredProjectConnectorSetup;
    readonly recommendedConnectors?: StoredProjectRecommendedConnectorSetup;
    readonly issueTracker?: IssueTrackerConnection | null;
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
    input.issueTracker,
  );
  if (!written.ok) throw conflict('project setup');
  return projectSetupResult(store, access, userId, brandId, false);
}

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

export function capabilitySetupDigestInput(
  params: Readonly<Record<string, unknown>>,
  brandId: string,
): Readonly<Record<string, unknown>> {
  return params.recommendedConnectors === undefined
    ? params
    : { ...params, brandId };
}
