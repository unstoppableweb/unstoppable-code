import 'server-only';
import {
  CAPABILITY_SETUP_ITEM_LIMIT,
  SHARED_CONNECTION_PROJECT_USES_MAX,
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

const EXCLUDED_PROJECTS_MAX = 2048;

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

async function ownConnections(
  db: Prisma.TransactionClient,
  userId: number,
  catalog: readonly SharedConnectionCatalogEntry[],
  brandId: string,
): Promise<SharedConnectionOwn[]> {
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
  return rows
    .flatMap((row) => {
      if (row.serverKey === null || seen.has(row.serverKey)) return [];
      seen.add(row.serverKey);
      return [{ serverKey: row.serverKey, name: row.label ?? row.displayName }];
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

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
      'Connect your own Slack account to use Slack.',
    );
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

const EMPTY_SETUP: StoredProjectCapabilitySetup = {
  version: 1,
  added: [],
  removed: [],
  dismissedRecommendations: [],
};

const FULL_PROJECT_COPY =
  'This project holds as many connectors as it can. Remove one from the project, then share the connector again.';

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
    tools: tools.map((tool: AccountMcpUpstreamTool): SharedConnectionTool => ({
      name: tool.name,
      ...(tool.title === undefined ? {} : { title: tool.title }),
      ...(tool.description === undefined
        ? {}
        : { description: tool.description }),
      ...(tool.readOnly === undefined ? {} : { readOnly: tool.readOnly }),
    })),
  };
}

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

type StoredConnectors = NonNullable<StoredProjectCapabilitySetup['connectors']>;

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

export async function assertOrganizationAdmin(
  userId: number,
  organizationExternalId: string,
): Promise<void> {
  await adminOrganization(prisma, userId, organizationExternalId);
}

function changedElsewhere(): OrganizationConnectionError {
  return new OrganizationConnectionError(
    'changed',
    'Someone else changed where this connection is used. Read it again and retry.',
  );
}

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
  await tx.organizationCapabilityDefaults.createMany({
    data: [
      { organizationId: organization.id, revision: 1, updatedByUserId: userId },
    ],
    skipDuplicates: true,
  });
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
    if (activeUsing > SHARED_CONNECTION_PROJECT_USES_MAX)
      throw refuse(
        'failed_precondition',
        `A connection can be used in at most ${SHARED_CONNECTION_PROJECT_USES_MAX} projects.`,
        { code: TOO_MANY },
      );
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

const CLEANUP_ATTEMPTS = 5;

export async function removeConnectorRefs(
  tx: Prisma.TransactionClient,
  organizationId: number,
  connectionExternalId: string,
): Promise<void> {
  const others = (refs: readonly CapabilitySetupConnectorRef[]) =>
    refs.filter((ref) => ref.id !== connectionExternalId);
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

function cleanupConflict(): WebCoreError {
  return new WebCoreError({
    kind: 'unavailable',
    message: 'The organization’s setup kept changing. Try again.',
    retry: { kind: 'same_idempotency_key' },
  });
}

const USAGE_DEFAULT_PAGE = 50;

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
    uses: page.map((row): SharedConnectionUse => ({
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
    })),
    nextCursor:
      rows.length > limit && last !== undefined ? last.id.toString() : null,
    filters,
  };
}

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
