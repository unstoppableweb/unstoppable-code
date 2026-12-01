import 'server-only';
import {
  CAPABILITY_SETUP_ITEM_LIMIT,
  StoredOrganizationConnectorDefaultsSchema,
  StoredProjectCapabilitySetupSchema,
  resolveProjectConnectorSet,
  type CapabilitySetupConnectorRef,
  type OrganizationConnection,
  type SharedConnectionCatalogEntry,
  type SharedConnectionOwn,
  type StoredProjectCapabilitySetup,
  type SharedConnectionTool,
  type SharedConnectionToolsResult,
  type SharedConnectionUsageListResult,
  type SharedConnectionUse,
} from '@canopy/protocol/canopy-core';
import {
  curatedMcpDesktopOnly,
  curatedMcpProviderOnly,
  isOrganizationShareableMcpServer,
} from '@canopy/protocol/mcp-catalog';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import type { AccountMcpUpstreamTool } from '@canopy/protocol/mcp-servers';
import { listOrganizationUpstreamTools } from '@/lib/mcp-connections/tool-listing';
import { createPrismaCapabilitySetupStore } from '@/lib/capability-setup/prisma-store';
import { projectConnectorsInUse } from '@/lib/capability-setup/service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { canUseProjectSharedConnections } from './use-policy';
import { isUuid } from '@/lib/uuid';
import { WebCoreError, refuse } from '@/lib/web-core/operations';
import { Prisma } from '../../../generated/client';
import {
  deleteUnreferencedPrivateRegistration,
  disconnectConnectionRow,
  startConnection,
  type StartConnectionResult,
  lockOrganizationConnection,
} from '@/lib/mcp-connections/service';

// ---------------------------------------------------------------------------
// The connections an organization holds (CAN-6245; spec FR-3.1, NFR-1).
//
// Organization owners and admins list, connect, reconnect, disconnect and
// remove them; other members are refused (they use a connection through a
// project, never manage it). Connecting always starts a fresh sign-in as the
// organization through the hosted connections service. Removing one takes
// it out of the organization's defaults and every project's setup in the
// same transaction.
// ---------------------------------------------------------------------------

const log = loggerFor('shared-connections/organization-connections');

export type OrganizationConnectionErrorCode =
  | 'notFound'
  | 'permissionDenied'
  | 'serverUnavailable'
  | 'changed';

export class OrganizationConnectionError extends Error {
  constructor(
    readonly code: OrganizationConnectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OrganizationConnectionError';
  }
}

interface AdminOrganization {
  readonly id: number;
  readonly externalId: string;
}

/** The organization, if the caller is one of its owners or admins. */
async function adminOrganization(
  db: Prisma.TransactionClient,
  userId: number,
  organizationExternalId: string,
): Promise<AdminOrganization> {
  const organization = isUuid(organizationExternalId)
    ? await db.organization.findFirst({
        where: { externalId: organizationExternalId, deletedAt: null },
        select: { id: true, externalId: true },
      })
    : null;
  const membership = organization
    ? await db.organizationUser.findUnique({
        where: {
          organizationId_userId: { organizationId: organization.id, userId },
        },
        select: { role: true },
      })
    : null;
  if (!organization || !membership)
    throw new OrganizationConnectionError(
      'notFound',
      'The organization was not found.',
    );
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN')
    throw new OrganizationConnectionError(
      'permissionDenied',
      'Only organization owners and admins manage the organization’s connections.',
    );
  return organization;
}

const CONNECTION_SELECT = {
  id: true,
  externalId: true,
  serverKey: true,
  configId: true,
  displayName: true,
  label: true,
  identityKind: true,
  status: true,
  connectedAt: true,
  clientRegistrationId: true,
  connectedByUser: { select: { name: true } },
} as const;

type ConnectionRow = Prisma.McpConnectionGetPayload<{
  select: typeof CONNECTION_SELECT;
}>;

const STATUS: Record<
  ConnectionRow['status'],
  OrganizationConnection['status']
> = {
  PENDING: 'pending',
  CONNECTED: 'connected',
  REAUTH_REQUIRED: 'needsSignIn',
  DISCONNECTED: 'disconnected',
};

function storedSetup(value: unknown): StoredProjectCapabilitySetup | null {
  if (value === null || value === undefined) return null;
  const parsed = StoredProjectCapabilitySetupSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function storedDefaults(value: unknown): CapabilitySetupConnectorRef[] {
  const parsed = StoredOrganizationConnectorDefaultsSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** The most projects a connection's `excludedProjects` names. */
const EXCLUDED_PROJECTS_MAX = 2048;

/**
 * Each connection's projects: added there, or a default not switched off;
 * and, for a default, the projects that switched it off.
 */
async function projectsByConnection(
  db: Prisma.TransactionClient,
  organizationId: number,
): Promise<{
  readonly projects: Map<string, { id: string; name: string }[]>;
  readonly excluded: Map<string, { id: string; name: string }[]>;
  readonly defaults: Set<string>;
}> {
  const [defaultsRow, projects] = await Promise.all([
    db.organizationCapabilityDefaults.findUnique({
      where: { organizationId },
      select: { connectorItems: true },
    }),
    db.trackedWorkspace.findMany({
      where: {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: organizationId,
        state: 'ACTIVE',
      },
      select: {
        externalId: true,
        name: true,
        capabilitySetup: true,
        visibility: true,
        purpose: true,
      },
    }),
  ]);
  const organizationDefaults = storedDefaults(defaultsRow?.connectorItems);
  const byConnection = new Map<string, { id: string; name: string }[]>();
  const excluded = new Map<string, { id: string; name: string }[]>();
  const append = (
    map: Map<string, { id: string; name: string }[]>,
    id: string,
    project: { id: string; name: string },
  ): void => {
    const list = map.get(id) ?? [];
    list.push(project);
    map.set(id, list);
  };
  for (const project of projects) {
    const entry = { id: project.externalId, name: project.name };
    const used = new Set<string>();
    for (const { ref } of resolveProjectConnectorSet({
      organizationDefaults,
      setup: storedSetup(project.capabilitySetup)?.connectors,
    })) {
      used.add(ref.id);
      append(byConnection, ref.id, entry);
    }
    // Exclusions name only the projects an admin's project list shows
    // (organization-visible projects, not private ones or default chats).
    if (project.visibility === 'ORGANIZATION' && project.purpose === 'PROJECT')
      for (const ref of organizationDefaults)
        if (!used.has(ref.id)) append(excluded, ref.id, entry);
  }
  return {
    projects: byConnection,
    excluded,
    defaults: new Set(organizationDefaults.map((ref) => ref.id)),
  };
}

function view(
  row: ConnectionRow,
  usage: Awaited<ReturnType<typeof projectsByConnection>>,
): OrganizationConnection {
  return {
    id: row.externalId,
    serverKey: row.serverKey,
    configId: row.configId,
    name: row.label ?? row.displayName,
    serviceName: row.displayName,
    label: row.label,
    identityKind: row.identityKind === 'BOT' ? 'bot' : 'user',
    status: STATUS[row.status],
    connectedBy: row.connectedByUser
      ? { name: row.connectedByUser.name }
      : null,
    connectedAt: row.connectedAt?.toISOString() ?? null,
    organizationDefault: usage.defaults.has(row.externalId),
    projects: usage.projects.get(row.externalId) ?? [],
    // The protocol caps the list at 2048 entries.
    excludedProjects: (usage.excluded.get(row.externalId) ?? []).slice(
      0,
      EXCLUDED_PROJECTS_MAX,
    ),
  };
}

async function organizationRow(
  db: Prisma.TransactionClient,
  organizationId: number,
  connectionExternalId: string,
): Promise<ConnectionRow> {
  const row = isUuid(connectionExternalId)
    ? await db.mcpConnection.findFirst({
        where: {
          externalId: connectionExternalId,
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: organizationId,
        },
        select: CONNECTION_SELECT,
      })
    : null;
  if (!row || !isOrganizationShareableMcpServer(row.serverKey))
    throw new OrganizationConnectionError(
      'notFound',
      'The connection was not found.',
    );
  return row;
}

/**
 * {@link organizationRow} read again under the connection's write lock, so a
 * disconnect or removal acts on what a concurrent sign-in left: the client
 * registration it retires is the one the row holds.
 */
async function lockedOrganizationRow(
  tx: Prisma.TransactionClient,
  organizationId: number,
  connectionExternalId: string,
): Promise<ConnectionRow> {
  const row = await organizationRow(tx, organizationId, connectionExternalId);
  await lockOrganizationConnection(tx, {
    ownerOrganizationId: organizationId,
    serverKey: row.serverKey,
    configId: row.configId,
  });
  return organizationRow(tx, organizationId, connectionExternalId);
}

async function connectableCatalog(
  brandId: string,
): Promise<SharedConnectionCatalogEntry[]> {
  return (await listActiveCuratedServers(brandId))
    .filter(
      (entry) =>
        isOrganizationShareableMcpServer(entry.key) &&
        !curatedMcpProviderOnly(entry) &&
        !curatedMcpDesktopOnly(entry),
    )
    .map((entry) => ({
      serverKey: entry.key,
      name: entry.name,
      identityKind: 'user',
      available: true,
    }));
}

export async function listOrganizationConnections(
  userId: number,
  organizationExternalId: string,
  db: Prisma.TransactionClient = prisma,
  /** The brand whose catalog the connect dialog offers; none to leave it out. */
  brandId?: string,
): Promise<{
  organizationId: string;
  connections: OrganizationConnection[];
  catalog?: SharedConnectionCatalogEntry[];
  yours?: SharedConnectionOwn[];
}> {
  const organization = await adminOrganization(
    db,
    userId,
    organizationExternalId,
  );
  const [rows, usage] = await Promise.all([
    db.mcpConnection.findMany({
      where: {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: organization.id,
      },
      select: CONNECTION_SELECT,
      orderBy: [{ displayName: 'asc' }, { createdAt: 'asc' }],
      take: 512,
    }),
    // The defaults and the project setups from one snapshot: the connector
    // projects update changes both in one commit.
    db === prisma
      ? prisma.$transaction((tx) => projectsByConnection(tx, organization.id), {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        })
      : projectsByConnection(db, organization.id),
  ]);
  const connections = rows
    .filter((row) => isOrganizationShareableMcpServer(row.serverKey))
    .map((row) => view(row, usage));
  if (brandId === undefined)
    return { organizationId: organization.externalId, connections };
  const catalog = await connectableCatalog(brandId);
  return {
    organizationId: organization.externalId,
    connections,
    catalog,
    yours: await ownConnections(db, userId, catalog, brandId),
  };
}

/**
 * The caller's own signed-in connections to catalog servers the organization
 * can hold (CAN-6251), one per server, for "Share with this project". Only
 * the server and its name: sharing one never reads its sign-in.
 */
async function ownConnections(
  db: Prisma.TransactionClient,
  userId: number,
  catalog: readonly SharedConnectionCatalogEntry[],
  brandId: string,
): Promise<SharedConnectionOwn[]> {
  // A service with several endpoints needs the admin to choose one, which
  // the share doesn't ask yet (deferred), so it isn't offered.
  const severalEndpoints = new Set(
    (await listActiveCuratedServers(brandId))
      .filter((entry) => (entry.urlOptions?.length ?? 0) > 1)
      .map((entry) => entry.key),
  );
  const available = catalog.filter(
    (entry) => entry.available && !severalEndpoints.has(entry.serverKey),
  );
  if (available.length === 0) return [];
  const rows = await db.mcpConnection.findMany({
    where: {
      ownerType: 'USER',
      userId,
      kind: 'CURATED',
      status: 'CONNECTED',
      serverKey: { in: available.map((entry) => entry.serverKey) },
    },
    select: { serverKey: true, displayName: true, label: true },
    orderBy: [{ displayName: 'asc' }, { createdAt: 'asc' }],
    take: 512,
  });
  const seen = new Set<string>();
  return (
    rows
      .flatMap((row) => {
        if (row.serverKey === null || seen.has(row.serverKey)) return [];
        seen.add(row.serverKey);
        return [
          { serverKey: row.serverKey, name: row.label ?? row.displayName },
        ];
      })
      // By the name shown, which is the label when there is one.
      .sort((left, right) => left.name.localeCompare(right.name))
  );
}

/** Where the admin signs in, or the new connection when none is needed. */
async function startResult(
  started: StartConnectionResult,
  organizationId: number,
): Promise<{
  authorizationUrl?: string;
  signInPath?: string;
  connection?: OrganizationConnection;
}> {
  if (started.authorizationUrl !== undefined)
    return {
      authorizationUrl: started.authorizationUrl,
      signInPath: started.signInPath,
    };
  const row = await organizationRow(
    prisma,
    organizationId,
    started.connection.id,
  );
  return {
    connection: view(row, await projectsByConnection(prisma, organizationId)),
  };
}

export async function connectOrganizationConnection(input: {
  readonly user: { readonly id: number };
  readonly brand: { readonly id: string; readonly displayName: string };
  readonly organizationId: string;
  readonly serverKey: string;
  readonly label?: string;
  readonly endpointUrl?: string;
  readonly returnTo?: string;
  /** "Share with this project" (CAN-6251): add the new connection to it. */
  readonly projectId?: string;
}): Promise<
  Awaited<ReturnType<typeof startResult>> & { connectionId?: string }
> {
  const organization = await adminOrganization(
    prisma,
    input.user.id,
    input.organizationId,
  );
  if (input.serverKey.startsWith('custom:'))
    throw new OrganizationConnectionError(
      'serverUnavailable',
      'An organization can hold catalog connectors only.',
    );
  if (!isOrganizationShareableMcpServer(input.serverKey))
    throw new OrganizationConnectionError(
      'serverUnavailable',
      // Stale clients can still submit Slack from an earlier catalog.
      'Connect your own Slack account to use Slack.',
    );
  // The project is checked before anything is created, so a project that
  // isn't the organization's leaves no connection behind.
  const project =
    input.projectId === undefined
      ? null
      : await organizationProject(
          prisma,
          input.user.id,
          organization.id,
          input.projectId,
        );
  const started = await startConnection({
    user: input.user,
    brand: input.brand,
    serverKey: input.serverKey,
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.endpointUrl === undefined
      ? {}
      : { endpointUrl: input.endpointUrl }),
    ...(input.returnTo === undefined ? {} : { returnTo: input.returnTo }),
    owner: { organizationId: organization.id },
  });
  const result = await startResult(started, organization.id);
  // Named on every connect, also while its sign-in is pending, so the page
  // that started it can offer its projects once it is connected.
  const connectionId =
    started.connection?.id ?? started.pendingOrganizationConnectionId;
  if (project === null)
    return connectionId === undefined ? result : { ...result, connectionId };
  if (connectionId === undefined)
    throw refuse(
      'internal',
      'The new connection could not be added to the project.',
    );
  try {
    await addConnectorRef(organization.id, project.id, connectionId);
  } catch (error) {
    // The connection was made for this project: one that couldn't be added
    // to it is taken away again, so a retry under the same key starts one
    // fresh connection rather than leaving one behind per attempt.
    await removeOrganizationConnection(
      input.user.id,
      input.organizationId,
      connectionId,
    ).catch((cleanup: unknown) => {
      log.warn('Shared connection not removed after a failed share', {
        errorName: cleanup instanceof Error ? cleanup.name : typeof cleanup,
      });
    });
    throw error;
  }
  return { ...result, connectionId };
}

/** A project setup with nothing stored yet. */
const EMPTY_SETUP: StoredProjectCapabilitySetup = {
  version: 1,
  added: [],
  removed: [],
  dismissedRecommendations: [],
};

const FULL_PROJECT_COPY =
  'This project holds as many connectors as it can. Remove one from the project, then share the connector again.';

/**
 * The organization project a share adds to, checked as the setup editor's
 * saves are: the caller may administer it (ADMINISTER on the tracked
 * workspace, the editor's own check), it is active and not archived, and it
 * has room for another connector. Checked before anything is created.
 */
async function organizationProject(
  db: Prisma.TransactionClient,
  userId: number,
  organizationId: number,
  projectExternalId: string,
): Promise<{ readonly id: number }> {
  const access = isUuid(projectExternalId)
    ? await createPrismaCapabilitySetupStore(db).projectAccess(
        userId,
        projectExternalId,
      )
    : null;
  if (access === null || access.organization.id !== organizationId)
    throw new OrganizationConnectionError(
      'notFound',
      'The project was not found.',
    );
  if (!access.canEdit)
    throw new OrganizationConnectionError(
      'permissionDenied',
      'Only people who manage this project can change its connectors.',
    );
  const project = await db.trackedWorkspace.findFirst({
    where: { id: access.trackedWorkspaceId, state: 'ACTIVE', archivedAt: null },
    select: { id: true, capabilitySetup: true },
  });
  if (!project)
    throw new OrganizationConnectionError(
      'notFound',
      'The project was not found.',
    );
  const added = storedSetup(project.capabilitySetup)?.connectors?.added ?? [];
  if (added.length >= CAPABILITY_SETUP_ITEM_LIMIT)
    throw refuse('failed_precondition', FULL_PROJECT_COPY);
  return { id: project.id };
}

/**
 * Adds a connection to a project's connectors, checked against the revision
 * it read as the setup editor's saves are, and reading again after losing a
 * race. Each write holds the connection's lock and checks it still exists, so
 * a removal that lands in between is never written back, and the project is
 * still active. A connection the project already holds is left as it is.
 */
async function addConnectorRef(
  organizationId: number,
  projectId: number,
  connectionExternalId: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const written = await prisma.$transaction(async (tx) => {
      await lockedOrganizationRow(tx, organizationId, connectionExternalId);
      const project = await tx.trackedWorkspace.findFirst({
        where: { id: projectId, state: 'ACTIVE', archivedAt: null },
        select: { capabilitySetup: true, capabilitySetupRevision: true },
      });
      if (!project)
        throw new OrganizationConnectionError(
          'notFound',
          'The project was not found.',
        );
      const setup = storedSetup(project.capabilitySetup);
      const connectors = setup?.connectors ?? {
        added: [],
        removed: [],
        limits: {},
      };
      if (connectors.added.some((ref) => ref.id === connectionExternalId))
        return true;
      if (connectors.added.length >= CAPABILITY_SETUP_ITEM_LIMIT)
        throw refuse('failed_precondition', FULL_PROJECT_COPY);
      const result = await tx.trackedWorkspace.updateMany({
        where: {
          id: projectId,
          capabilitySetupRevision: project.capabilitySetupRevision,
        },
        data: {
          capabilitySetup: {
            ...(setup ?? EMPTY_SETUP),
            connectors: {
              ...connectors,
              added: [
                ...connectors.added,
                { kind: 'connector', id: connectionExternalId },
              ],
            },
          },
          capabilitySetupRevision: { increment: 1 },
        },
      });
      return result.count > 0;
    });
    if (written) return;
    if (attempt + 1 >= CLEANUP_ATTEMPTS) throw cleanupConflict();
  }
}

export async function reconnectOrganizationConnection(input: {
  readonly user: { readonly id: number };
  readonly brand: { readonly id: string; readonly displayName: string };
  readonly organizationId: string;
  readonly connectionId: string;
  readonly returnTo?: string;
}): Promise<Awaited<ReturnType<typeof startResult>>> {
  const organization = await adminOrganization(
    prisma,
    input.user.id,
    input.organizationId,
  );
  const row = await organizationRow(
    prisma,
    organization.id,
    input.connectionId,
  );
  return startResult(
    await startConnection({
      user: input.user,
      brand: input.brand,
      serverKey: row.serverKey,
      configId: row.configId,
      ...(input.returnTo === undefined ? {} : { returnTo: input.returnTo }),
      owner: { organizationId: organization.id },
    }),
    organization.id,
  );
}

/**
 * Every tool an organization connection's server offers (CAN-6248), for an
 * owner or admin choosing a project's tool limit, or for a person on
 * `projectExternalId`, which holds the connection, choosing an automation's
 * allowed writes (CAN-6252).
 */
export async function listOrganizationConnectionTools(
  userId: number,
  organizationExternalId: string,
  connectionExternalId: string,
  projectExternalId?: string,
): Promise<SharedConnectionToolsResult> {
  const organization =
    projectExternalId === undefined
      ? await adminOrganization(prisma, userId, organizationExternalId)
      : await projectUserOrganization(
          userId,
          organizationExternalId,
          projectExternalId,
          connectionExternalId,
        );
  await organizationRow(prisma, organization.id, connectionExternalId);
  const tools = await listOrganizationUpstreamTools(
    { id: userId },
    organization.id,
    connectionExternalId,
  );
  return {
    tools: tools.map(
      (tool: AccountMcpUpstreamTool): SharedConnectionTool => ({
        name: tool.name,
        ...(tool.title === undefined ? {} : { title: tool.title }),
        ...(tool.description === undefined
          ? {}
          : { description: tool.description }),
        ...(tool.readOnly === undefined ? {} : { readOnly: tool.readOnly }),
      }),
    ),
  };
}

/**
 * The organization, when the person may use `projectExternalId`'s shared
 * connections and the project holds the connection; refused otherwise, as
 * the proxy would refuse their calls to it.
 */
async function projectUserOrganization(
  userId: number,
  organizationExternalId: string,
  projectExternalId: string,
  connectionExternalId: string,
): Promise<AdminOrganization> {
  const decision = await canUseProjectSharedConnections(
    userId,
    projectExternalId,
  );
  if (
    !decision.ok ||
    decision.project.organizationExternalId !== organizationExternalId
  )
    throw new OrganizationConnectionError(
      decision.ok || decision.reason === 'notFound'
        ? 'notFound'
        : 'permissionDenied',
      decision.ok || decision.reason === 'notFound'
        ? 'The project was not found.'
        : 'You need to be on the project to use its shared connections.',
    );
  // One snapshot of the setup and the defaults, as the proxy reads them.
  const inUse = await prisma.$transaction(
    (tx) =>
      projectConnectorsInUse(
        createPrismaCapabilitySetupStore(tx),
        decision.project,
      ),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (!inUse.some(({ ref }) => ref.id === connectionExternalId))
    throw new OrganizationConnectionError(
      'notFound',
      'The connection isn’t shared with the project.',
    );
  return {
    id: decision.project.organizationId,
    externalId: decision.project.organizationExternalId,
  };
}

export async function disconnectOrganizationConnection(
  userId: number,
  organizationExternalId: string,
  connectionExternalId: string,
): Promise<OrganizationConnection> {
  return prisma.$transaction(async (tx) => {
    const organization = await adminOrganization(
      tx,
      userId,
      organizationExternalId,
    );
    const row = await lockedOrganizationRow(
      tx,
      organization.id,
      connectionExternalId,
    );
    await disconnectConnectionRow(tx, row);
    return view(
      await organizationRow(tx, organization.id, connectionExternalId),
      await projectsByConnection(tx, organization.id),
    );
  });
}

/**
 * Deletes an organization connection and takes it out of the organization's
 * defaults and every project's setup (added, switched off and limits), each
 * under its own revision, in one transaction. Answers the projects it left.
 */
export async function removeOrganizationConnection(
  userId: number,
  organizationExternalId: string,
  connectionExternalId: string,
): Promise<{ projects: { id: string; name: string }[] }> {
  return prisma.$transaction(async (tx) => {
    const organization = await adminOrganization(
      tx,
      userId,
      organizationExternalId,
    );
    const row = await lockedOrganizationRow(
      tx,
      organization.id,
      connectionExternalId,
    );
    const usage = await projectsByConnection(tx, organization.id);
    await removeConnectorRefs(tx, organization.id, connectionExternalId);
    await tx.mcpOAuthPendingFlow.deleteMany({
      where: { connectionId: row.id },
    });
    const removed = await tx.mcpConnection.delete({ where: { id: row.id } });
    if (removed.clientRegistrationId)
      await deleteUnreferencedPrivateRegistration(
        tx,
        removed.clientRegistrationId,
      );
    return { projects: usage.projects.get(connectionExternalId) ?? [] };
  });
}

/** A connection's place in one project's connector setup. */
type StoredConnectors = NonNullable<StoredProjectCapabilitySetup['connectors']>;

/**
 * A project's connectors with `ref` used (`use`) or not, under defaults that
 * do (`defaultOn`) or don't name it, changing as little as it can: an
 * addition or a switch-off it already has is kept, and only a project that
 * stops using it (`wasUsing`) loses its tool limit there.
 */
function connectorsWithUse(
  connectors: StoredConnectors,
  ref: CapabilitySetupConnectorRef,
  use: boolean,
  wasUsing: boolean,
  defaultOn: boolean,
): StoredConnectors {
  const others = (refs: readonly CapabilitySetupConnectorRef[]) =>
    refs.filter((item) => item.id !== ref.id);
  const wasAdded = connectors.added.some((item) => item.id === ref.id);
  const wasRemoved = connectors.removed.some((item) => item.id === ref.id);
  const added = use
    ? defaultOn
      ? connectors.added
      : wasAdded
        ? connectors.added
        : [...connectors.added, ref]
    : others(connectors.added);
  // A project that adds it itself keeps a switch-off it stored: it uses it
  // through the addition, and the switch-off still applies if that goes.
  const removed = defaultOn
    ? use
      ? wasAdded
        ? connectors.removed
        : others(connectors.removed)
      : wasRemoved
        ? connectors.removed
        : [...others(connectors.removed), ref]
    : connectors.removed;
  const limits: Record<string, string[]> = {};
  for (const [id, tools] of Object.entries(connectors.limits))
    if (use || !wasUsing || id !== ref.id) limits[id] = tools;
  return { added, removed, limits };
}

const TOO_MANY = 'core.integration.sharedConnection.tooMany';

/**
 * Refuses anyone but the organization's owners and admins. A keyed write's
 * caller checks it before a replay, so a stored outcome never answers a
 * caller who lost the role.
 */
export async function assertOrganizationAdmin(
  userId: number,
  organizationExternalId: string,
): Promise<void> {
  await adminOrganization(prisma, userId, organizationExternalId);
}

/** The most projects a connection's view lists (the protocol's cap). */
const CONNECTION_PROJECTS_MAX = 2048;

function changedElsewhere(): OrganizationConnectionError {
  return new OrganizationConnectionError(
    'changed',
    'Someone else changed where this connection is used. Read it again and retry.',
  );
}

/**
 * Sets where an organization connection is used, in the caller's
 * transaction: every project (an organization default) or only the projects
 * that use it, with the caller's per-project changes. The caller's admin
 * role, the defaults row and every project row of the organization are
 * locked first, so no role change, default change or setup save interleaves
 * with this one. The default must still be what the caller read, and each
 * changed project must still use it as the caller read; otherwise nothing is
 * written (`changed`). Every project the caller didn't change, private and
 * archived ones included, keeps its use across a default change, so
 * switching the default never gives or takes the connection anywhere the
 * caller didn't ask. Each written setup and the defaults are checked against
 * their storage limits and written under the revision read, bumping it.
 */
export async function applyOrganizationConnectionProjects(
  tx: Prisma.TransactionClient,
  userId: number,
  organizationExternalId: string,
  connectionExternalId: string,
  input: OrganizationConnectionProjectsInput,
): Promise<OrganizationConnection> {
  const organization = await adminOrganization(
    tx,
    userId,
    organizationExternalId,
  );
  await lockedOrganizationRow(tx, organization.id, connectionExternalId);
  // The role again, held until commit: a demotion either lands first (and
  // refuses this) or waits for it.
  const held = await tx.$queryRaw<{ role: string }[]>`
      SELECT role FROM organization_users
      WHERE organization_id = ${organization.id} AND user_id = ${userId}
      FOR SHARE`;
  if (held[0]?.role !== 'OWNER' && held[0]?.role !== 'ADMIN')
    throw new OrganizationConnectionError(
      'permissionDenied',
      'Only organization owners and admins manage the organization’s connections.',
    );
  const ref: CapabilitySetupConnectorRef = {
    kind: 'connector',
    id: connectionExternalId,
  };
  // With no defaults row yet, one is created so the write below is
  // revision-checked like every other.
  await tx.organizationCapabilityDefaults.createMany({
    data: [
      { organizationId: organization.id, revision: 1, updatedByUserId: userId },
    ],
    skipDuplicates: true,
  });
  // The defaults and every project of the organization, locked until
  // commit, so what is read below is what the writes replace.
  await tx.$executeRaw`
      SELECT 1 FROM organization_capability_defaults
      WHERE organization_id = ${organization.id}
      FOR UPDATE`;
  await tx.$executeRaw`
      SELECT 1 FROM tracked_workspaces
      WHERE owner_organization_id = ${organization.id}
      FOR UPDATE`;
  const defaultsRow = await tx.organizationCapabilityDefaults.findUnique({
    where: { organizationId: organization.id },
    select: { connectorItems: true, revision: true },
  });
  if (!defaultsRow) throw changedElsewhere();
  const defaults = storedDefaults(defaultsRow.connectorItems);
  const wasDefault = defaults.some((item) => item.id === ref.id);
  if (wasDefault !== input.expectedEveryProject) throw changedElsewhere();
  const projects = (
    await tx.trackedWorkspace.findMany({
      where: {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: organization.id,
      },
      select: {
        id: true,
        externalId: true,
        state: true,
        visibility: true,
        purpose: true,
        capabilitySetup: true,
        capabilitySetupRevision: true,
      },
    })
  ).filter((project) => project.state !== 'DELETED');
  const byId = new Map(
    projects.map((project) => [project.externalId, project]),
  );
  const connectorsOf = (setup: unknown): StoredConnectors =>
    storedSetup(setup)?.connectors ?? { added: [], removed: [], limits: {} };
  const uses = (setup: unknown): boolean =>
    resolveProjectConnectorSet({
      organizationDefaults: defaults,
      setup: connectorsOf(setup),
    }).some((item) => item.ref.id === ref.id);
  const changes = new Map<string, boolean>();
  for (const change of input.changes) {
    const project = byId.get(change.projectId);
    // Only the projects an admin's project list shows can be changed.
    if (
      !project ||
      project.state !== 'ACTIVE' ||
      project.visibility !== 'ORGANIZATION' ||
      project.purpose !== 'PROJECT'
    )
      throw new OrganizationConnectionError(
        'notFound',
        'The project was not found.',
      );
    if (uses(project.capabilitySetup) !== change.using)
      throw changedElsewhere();
    changes.set(project.externalId, change.use);
  }
  const defaultOn = input.everyProject;
  const nextDefaults = defaultOn
    ? [...defaults.filter((item) => item.id !== ref.id), ref]
    : defaults.filter((item) => item.id !== ref.id);
  if (nextDefaults.length > CAPABILITY_SETUP_ITEM_LIMIT)
    throw refuse(
      'failed_precondition',
      'The organization already has as many default connectors as it can hold.',
      { code: TOO_MANY },
    );
  let activeUsing = 0;
  for (const project of projects) {
    const current = connectorsOf(project.capabilitySetup);
    const wasUsing = uses(project.capabilitySetup);
    // A project an admin's list doesn't show (private, default chats,
    // archived) never
    // gets the connection from here: it keeps a use only while the default
    // it inherits stays on, or when it added the connection itself.
    const shown =
      project.state === 'ACTIVE' &&
      project.visibility === 'ORGANIZATION' &&
      project.purpose === 'PROJECT';
    const use =
      changes.get(project.externalId) ??
      (shown
        ? wasUsing
        : current.added.some((item) => item.id === ref.id) ||
          (wasUsing && wasDefault && defaultOn));
    if (use && project.state === 'ACTIVE') activeUsing += 1;
    if (activeUsing > CONNECTION_PROJECTS_MAX)
      throw refuse(
        'failed_precondition',
        `A connection can be used in at most ${CONNECTION_PROJECTS_MAX} projects.`,
        { code: TOO_MANY },
      );
    // A project the admin can't see keeps its tool limit: only its own
    // admins change that, and it applies again if the default returns.
    const next = connectorsWithUse(
      current,
      ref,
      use,
      wasUsing && shown,
      defaultOn,
    );
    if (JSON.stringify(next) === JSON.stringify(current)) continue;
    if (
      next.added.length > CAPABILITY_SETUP_ITEM_LIMIT ||
      next.removed.length > CAPABILITY_SETUP_ITEM_LIMIT
    )
      throw refuse('failed_precondition', FULL_PROJECT_COPY, {
        code: TOO_MANY,
      });
    const written = await tx.trackedWorkspace.updateMany({
      where: {
        id: project.id,
        capabilitySetupRevision: project.capabilitySetupRevision,
      },
      data: {
        capabilitySetup: {
          ...(storedSetup(project.capabilitySetup) ?? EMPTY_SETUP),
          connectors: next,
        },
        capabilitySetupRevision: { increment: 1 },
      },
    });
    if (written.count === 0) throw changedElsewhere();
  }
  // The defaults are written under their revision even when unchanged, so
  // a concurrent default change can't interleave with these writes.
  const written = await tx.organizationCapabilityDefaults.updateMany({
    where: {
      organizationId: organization.id,
      revision: defaultsRow.revision,
    },
    data: {
      connectorItems: nextDefaults,
      revision: { increment: 1 },
      updatedByUserId: userId,
    },
  });
  if (written.count === 0) throw changedElsewhere();
  return view(
    await organizationRow(tx, organization.id, connectionExternalId),
    await projectsByConnection(tx, organization.id),
  );
}

export interface OrganizationConnectionProjectsInput {
  readonly everyProject: boolean;
  readonly expectedEveryProject: boolean;
  readonly changes: readonly {
    readonly projectId: string;
    readonly use: boolean;
    readonly using: boolean;
  }[];
}

/** `applyOrganizationConnectionProjects` in a transaction of its own. */
export function setOrganizationConnectionProjects(
  userId: number,
  organizationExternalId: string,
  connectionExternalId: string,
  input: OrganizationConnectionProjectsInput,
): Promise<OrganizationConnection> {
  return prisma.$transaction((tx) =>
    applyOrganizationConnectionProjects(
      tx,
      userId,
      organizationExternalId,
      connectionExternalId,
      input,
    ),
  );
}

/**
 * The organization connections an archived project used that no active
 * project uses any more (CAN-6253), for an owner or admin to choose to
 * disconnect after the archive. Read in the archive's own transaction, after
 * the project left the active ones. Empty for anyone else (they can't
 * disconnect), and leaves out connections already disconnected. Nothing is
 * changed here: the archive only offers.
 */
export async function connectionsOnlyArchivedProjectUsed(
  tx: Prisma.TransactionClient,
  userId: number,
  organizationId: number,
  trackedWorkspaceId: number,
): Promise<{ id: string; name: string }[]> {
  const membership = await tx.organizationUser.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true },
  });
  if (membership?.role !== 'OWNER' && membership?.role !== 'ADMIN') return [];
  const [project, defaultsRow, usage] = await Promise.all([
    tx.trackedWorkspace.findUnique({
      where: { id: trackedWorkspaceId },
      select: { capabilitySetup: true },
    }),
    tx.organizationCapabilityDefaults.findUnique({
      where: { organizationId },
      select: { connectorItems: true },
    }),
    projectsByConnection(tx, organizationId),
  ]);
  if (!project) return [];
  const onlyHere = new Set(
    resolveProjectConnectorSet({
      organizationDefaults: storedDefaults(defaultsRow?.connectorItems),
      setup: storedSetup(project.capabilitySetup)?.connectors,
    })
      .map(({ ref }) => ref.id)
      .filter((id) => (usage.projects.get(id) ?? []).length === 0),
  );
  if (onlyHere.size === 0) return [];
  const rows = await tx.mcpConnection.findMany({
    where: {
      externalId: { in: [...onlyHere].filter(isUuid) },
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: organizationId,
    },
    select: {
      externalId: true,
      label: true,
      displayName: true,
      status: true,
      serverKey: true,
    },
    orderBy: [{ displayName: 'asc' }, { createdAt: 'asc' }],
  });
  return rows
    .filter(
      (row) =>
        onlyHere.has(row.externalId) &&
        row.status !== 'DISCONNECTED' &&
        isOrganizationShareableMcpServer(row.serverKey),
    )
    .map((row) => ({ id: row.externalId, name: row.label ?? row.displayName }));
}

/** How often a revision-checked cleanup write reads again after losing a race. */
const CLEANUP_ATTEMPTS = 5;

/**
 * Takes a connection out of the organization's default connections and each
 * of its projects' connector setups. Each write is checked against the
 * revision it read, as the setup editors' are, and bumps it, for every
 * project and the defaults whether or not they held the connection: an
 * editor who saved in between is read again rather than overwritten, and a
 * save checked against the old revision (which may have checked the
 * connection before it was deleted) fails rather than storing it.
 */
export async function removeConnectorRefs(
  tx: Prisma.TransactionClient,
  organizationId: number,
  connectionExternalId: string,
): Promise<void> {
  const others = (refs: readonly CapabilitySetupConnectorRef[]) =>
    refs.filter((ref) => ref.id !== connectionExternalId);
  // With no defaults row yet, a first save expects revision 0 and creates
  // one. Creating it here (or finding a concurrent one) and moving its
  // revision below makes such a save, checked before this removal, fail.
  await tx.organizationCapabilityDefaults.createMany({
    data: [{ organizationId, revision: 1 }],
    skipDuplicates: true,
  });
  for (let attempt = 0; ; attempt += 1) {
    const defaults = await tx.organizationCapabilityDefaults.findUnique({
      where: { organizationId },
      select: { connectorItems: true, revision: true },
    });
    const stored = storedDefaults(defaults?.connectorItems);
    if (!defaults) break;
    const written = await tx.organizationCapabilityDefaults.updateMany({
      where: { organizationId, revision: defaults.revision },
      data: { connectorItems: others(stored), revision: { increment: 1 } },
    });
    if (written.count > 0) break;
    if (attempt + 1 >= CLEANUP_ATTEMPTS) throw cleanupConflict();
  }
  const projects = await tx.trackedWorkspace.findMany({
    where: {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: organizationId,
    },
    select: { id: true },
  });
  for (const { id } of projects) {
    for (let attempt = 0; ; attempt += 1) {
      const project = await tx.trackedWorkspace.findUnique({
        where: { id },
        select: { capabilitySetup: true, capabilitySetupRevision: true },
      });
      if (!project) break;
      const setup = storedSetup(project.capabilitySetup);
      const connectors = setup?.connectors;
      const limits = { ...connectors?.limits };
      delete limits[connectionExternalId];
      // Every setup's revision moves, even one without the connection: a
      // save that checked the connection before this removal then fails its
      // revision check instead of storing a binding to a deleted connection.
      const written = await tx.trackedWorkspace.updateMany({
        where: { id, capabilitySetupRevision: project.capabilitySetupRevision },
        data: {
          ...(setup && connectors
            ? {
                capabilitySetup: {
                  ...setup,
                  connectors: {
                    added: others(connectors.added),
                    removed: others(connectors.removed),
                    limits,
                  },
                },
              }
            : {}),
          capabilitySetupRevision: { increment: 1 },
        },
      });
      if (written.count > 0) break;
      if (attempt + 1 >= CLEANUP_ATTEMPTS) throw cleanupConflict();
    }
  }
}

/** Editors kept saving over the cleanup; the removal is rolled back. */
function cleanupConflict(): WebCoreError {
  return new WebCoreError({
    kind: 'unavailable',
    message: 'The organization’s setup kept changing. Try again.',
    // A keyed operation's retry: the claim is released on failure.
    retry: { kind: 'same_idempotency_key' },
  });
}

// --- The usage list (CAN-6249, phase 08) -------------------------------------

const USAGE_DEFAULT_PAGE = 50;

/** The id of a row of the organization's, or null when it names none. */
async function usageFilterId(
  db: Prisma.TransactionClient,
  organizationId: number,
  kind: 'connection' | 'project' | 'person',
  externalId: string | undefined,
): Promise<number | null | undefined> {
  if (externalId === undefined) return undefined;
  if (!isUuid(externalId)) return null;
  if (kind === 'connection')
    return (
      (
        await db.mcpConnection.findFirst({
          where: {
            externalId,
            ownerType: 'ORGANIZATION',
            ownerOrganizationId: organizationId,
          },
          select: { id: true },
        })
      )?.id ?? null
    );
  if (kind === 'project')
    return (
      (
        await db.trackedWorkspace.findFirst({
          where: {
            externalId,
            ownerType: 'ORGANIZATION',
            ownerOrganizationId: organizationId,
          },
          select: { id: true },
        })
      )?.id ?? null
    );
  return (
    (
      await db.organizationUser.findFirst({
        where: { organizationId, user: { externalId } },
        select: { userId: true },
      })
    )?.userId ?? null
  );
}

/**
 * The uses of the organization's connections (CAN-6249; spec FR-9), newest
 * first, for its owners and admins: filtered by connection, project and
 * person, a page at a time. A filter naming something that isn't the
 * organization's matches nothing. Uses are kept 180 days.
 */
export async function listSharedConnectionUses(
  userId: number,
  input: {
    readonly organizationId: string;
    readonly connectionId?: string;
    readonly projectId?: string;
    readonly personId?: string;
    readonly cursor?: string;
    readonly limit?: number;
  },
  db: Prisma.TransactionClient = prisma,
): Promise<SharedConnectionUsageListResult> {
  const organization = await adminOrganization(
    db,
    userId,
    input.organizationId,
  );
  const [connectionId, trackedWorkspaceId, personId] = await Promise.all([
    usageFilterId(db, organization.id, 'connection', input.connectionId),
    usageFilterId(db, organization.id, 'project', input.projectId),
    usageFilterId(db, organization.id, 'person', input.personId),
  ]);
  const filters = await usageFilterOptions(db, organization.id);
  const unmatched =
    connectionId === null ||
    trackedWorkspaceId === null ||
    personId === null ||
    (input.cursor !== undefined && !/^\d{1,19}$/.test(input.cursor));
  if (unmatched) return { uses: [], nextCursor: null, filters };
  const limit = input.limit ?? USAGE_DEFAULT_PAGE;
  const rows = await db.sharedConnectionUsageEvent.findMany({
    where: {
      organizationId: organization.id,
      ...(connectionId === undefined ? {} : { connectionId }),
      ...(trackedWorkspaceId === undefined ? {} : { trackedWorkspaceId }),
      ...(personId === undefined ? {} : { userId: personId }),
      ...(input.cursor === undefined
        ? {}
        : { id: { lt: BigInt(input.cursor) } }),
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      createdAt: true,
      connectionName: true,
      projectName: true,
      chatId: true,
      runKind: true,
      method: true,
      tool: true,
      outcome: true,
      reason: true,
      connection: { select: { externalId: true } },
      user: { select: { externalId: true, name: true } },
      trackedWorkspace: { select: { externalId: true } },
    },
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    uses: page.map(
      (row): SharedConnectionUse => ({
        id: row.id.toString(),
        at: row.createdAt.toISOString(),
        connection: {
          id: row.connection?.externalId ?? null,
          name: row.connectionName,
        },
        person: row.user
          ? { id: row.user.externalId, name: row.user.name }
          : null,
        project:
          row.projectName === null
            ? null
            : {
                id: row.trackedWorkspace?.externalId ?? null,
                name: row.projectName,
              },
        chatId: row.chatId,
        runKind: row.runKind,
        method: row.method,
        tool: row.tool,
        outcome: row.outcome === 'ALLOWED' ? 'allowed' : 'refused',
        reason: row.reason,
      }),
    ),
    nextCursor:
      rows.length > limit && last !== undefined ? last.id.toString() : null,
    filters,
  };
}

/** What the usage filters can choose, by name. */
async function usageFilterOptions(
  db: Prisma.TransactionClient,
  organizationId: number,
): Promise<SharedConnectionUsageListResult['filters']> {
  const [connections, projects, members] = await Promise.all([
    db.mcpConnection.findMany({
      where: { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationId },
      select: { externalId: true, label: true, displayName: true },
      orderBy: { displayName: 'asc' },
      take: 1024,
    }),
    db.trackedWorkspace.findMany({
      where: {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: organizationId,
        state: { not: 'DELETED' },
      },
      select: { externalId: true, name: true },
      orderBy: { name: 'asc' },
      take: 4096,
    }),
    db.organizationUser.findMany({
      where: { organizationId },
      select: { user: { select: { externalId: true, name: true } } },
      take: 4096,
    }),
  ]);
  return {
    connections: connections.map((row) => ({
      id: row.externalId,
      name: row.label ?? row.displayName,
    })),
    projects: projects.map((row) => ({ id: row.externalId, name: row.name })),
    people: members
      .map((member) => ({ id: member.user.externalId, name: member.user.name }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
}
