import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  buildCustomAgentVisibilityWhere,
  canManageSharedResource,
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerForCreate,
  SharedResourceAuthError,
  sharedByUserIdForCreate,
  sharedByUserIdUpdate,
  sharedResourceAuthErrorResponse,
  type SharedResourceShareScope,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
  type LibraryCreateOptions,
  type LibraryDeleteOptions,
  type LibraryExpectedOwner,
  type LibraryUpdateOptions,
} from '@/lib/shared-resources/library-create-receipt';
import {
  CUSTOM_AGENT_INCLUDE,
  toAgentOwnerApi,
  toSharedAgentDetail,
  toSharedAgentSummary,
  type CustomAgentRecord,
} from './agent-api';
import {
  AgentParseError,
  parseSharedAgent,
  servedAgentDocument,
} from './agent-parser';
import { buildAgentRevisionCreateData } from './agent-revisions';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import type { Prisma } from '../../../generated/client';
import {
  agentSharePath,
  type PublicAgentShareSnapshot,
  type SharedAgentPublicShareInfo,
} from '@canopy/protocol';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import {
  applyCapabilityPackageAttachment,
  pinCapabilityPackageForPublicShare,
} from '@/lib/pipelines/pipeline-package-service';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { requiredPipelinePackageClientVersion } from '@canopy/protocol/pipelines';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  notifySharedItemUpdated,
  type SharedItemUpdateTrigger,
} from '@/lib/shared-item-updates/notify-service';

interface ParsedCreateRequest {
  agent: unknown;
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
}

interface ParsedUpdateRequest {
  agent: unknown;
  expectedContentHash?: string;
  shareScope?: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  detachPackage?: boolean;
  revokePublicShare?: { externalId: string; updatedAt: Date };
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const QUERY_MODE_INSENSITIVE = 'insensitive' as const;

function recordAgentPublicShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  entityExternalId: string,
  actorUserId: number,
): void {
  void recordShareEvent({
    entityType: 'AGENT',
    eventType,
    surface: 'API',
    audience: 'PUBLIC',
    entityExternalId,
    actorUserId,
  });
}

/**
 * Tell installers an agent they installed has new content. Runs after the
 * owner's write commits. Scheduling must never fail that save.
 */
function scheduleAgentUpdateNotification(
  agentId: number,
  contentHash: string,
  actorUserId: number,
  trigger: SharedItemUpdateTrigger,
): void {
  try {
    notifySharedItemUpdated({
      kind: 'agent',
      itemId: agentId,
      contentHash,
      actorUserId,
      trigger,
    });
  } catch {
    // The notify service already swallows its own failures.
  }
}

function recordAgentScopedShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  agent: Pick<CustomAgentRecord, 'ownerType' | 'externalId'>,
  actorUserId: number,
): void {
  if (agent.ownerType !== 'TEAM' && agent.ownerType !== 'ORGANIZATION') return;
  void recordShareEvent({
    entityType: 'AGENT',
    eventType,
    surface: 'API',
    audience: agent.ownerType,
    entityExternalId: agent.externalId,
    actorUserId,
  });
}

function recordAgentOwnerTransition(
  previous: CustomAgentRecord,
  next: CustomAgentRecord,
  actorUserId: number,
): void {
  const changed =
    previous.ownerType !== next.ownerType ||
    previous.ownerUserId !== next.ownerUserId ||
    previous.ownerOrganizationTeamId !== next.ownerOrganizationTeamId ||
    previous.ownerOrganizationId !== next.ownerOrganizationId;
  if (!changed) return;
  recordAgentScopedShareEvent('REVOKED', previous, actorUserId);
  recordAgentScopedShareEvent('PUBLISHED', next, actorUserId);
}

export class AgentServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'AgentServiceError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isForeignKeyConstraintError(error: unknown): boolean {
  return isRecord(error) && error.code === 'P2003';
}

function isPrismaInputJsonValue(
  value: unknown,
): value is Prisma.InputJsonValue {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => item === null || isPrismaInputJsonValue(item));
  }
  if (isRecord(value)) {
    return Object.values(value).every(
      (item) => item === null || isPrismaInputJsonValue(item),
    );
  }
  return false;
}

function requirePrismaInputJsonValue(value: unknown): Prisma.InputJsonValue {
  if (!isPrismaInputJsonValue(value)) {
    throw new AgentServiceError(500, 'Stored Agent snapshot is not valid JSON');
  }
  return value;
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') return DEFAULT_LIMIT;
  if (!/^\d+$/.test(value)) {
    throw new AgentServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  const limit = Number.parseInt(value, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new AgentServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  return limit;
}

function parseShareScope(value: unknown): SharedResourceShareScope {
  if (value === undefined) return 'private';
  if (value === 'private' || value === 'team' || value === 'organization') {
    return value;
  }
  throw new AgentParseError(
    'shareScope must be one of: private, team, organization',
  );
}

function parseOptionalUuid(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (!isUuid(value))
    throw new AgentParseError(`${fieldName} must be a valid UUID`);
  return value;
}

function parseExpectedContentHash(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new AgentParseError('expectedContentHash must be a non-empty string');
  }
  return value;
}

function parseRevokePublicShare(
  value: unknown,
): ParsedUpdateRequest['revokePublicShare'] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    !isUuid(value.externalId) ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new AgentParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  const updatedAt = new Date(value.updatedAt);
  if (Number.isNaN(updatedAt.getTime())) {
    throw new AgentParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  return { externalId: value.externalId, updatedAt };
}

function parseCapabilityPackageFields(body: Record<string, unknown>): {
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  detachPackage?: boolean;
} {
  const committedPackageUploadId = parseOptionalUuid(
    body.committedPackageUploadId,
    'committedPackageUploadId',
  );
  if (body.capabilityPackage === undefined) {
    return committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId };
  }
  if (body.capabilityPackage === null) return { detachPackage: true };
  if (
    !isRecord(body.capabilityPackage) ||
    !isPipelinePackageDigest(body.capabilityPackage.digest)
  ) {
    throw new AgentParseError(
      'capabilityPackage.digest must be a package digest',
    );
  }
  return {
    expectedPackageDigest: body.capabilityPackage.digest,
    ...(committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId }),
  };
}

function parseCreateRequestBody(bodyText: string): ParsedCreateRequest {
  if (!bodyText.trim())
    throw new AgentParseError('Agent document cannot be empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new AgentParseError('Request body is not valid JSON');
  }
  if (!isRecord(parsed) || !('agent' in parsed)) {
    throw new AgentParseError('agent is required');
  }
  const shareScope = parseShareScope(parsed.shareScope);
  const teamId = parseOptionalUuid(parsed.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    parsed.organizationId,
    'organizationId',
  );
  if (shareScope === 'team' && !teamId) {
    throw new AgentParseError('teamId is required when shareScope is "team"');
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new AgentParseError(
      'organizationId is required when shareScope is "organization"',
    );
  }
  return {
    agent: parsed.agent,
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    ...parseCapabilityPackageFields(parsed),
  };
}

function parseUpdateRequestBody(bodyText: string): ParsedUpdateRequest {
  if (!bodyText.trim())
    throw new AgentParseError('Agent document cannot be empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new AgentParseError('Request body is not valid JSON');
  }
  if (!isRecord(parsed) || !('agent' in parsed)) {
    throw new AgentParseError('agent is required');
  }
  const shareScope =
    parsed.shareScope === undefined
      ? undefined
      : parseShareScope(parsed.shareScope);
  const teamId = parseOptionalUuid(parsed.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    parsed.organizationId,
    'organizationId',
  );
  if (shareScope === 'team' && !teamId) {
    throw new AgentParseError('teamId is required when shareScope is "team"');
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new AgentParseError(
      'organizationId is required when shareScope is "organization"',
    );
  }
  return {
    agent: parsed.agent,
    expectedContentHash: parseExpectedContentHash(parsed.expectedContentHash),
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    revokePublicShare: parseRevokePublicShare(parsed.revokePublicShare),
    ...parseCapabilityPackageFields(parsed),
  };
}

async function attachAgentCapabilityPackage(
  tx: Prisma.TransactionClient,
  agentId: number,
  ownerUserId: number,
  request: {
    expectedPackageDigest?: string;
    committedPackageUploadId?: string;
    detachPackage?: boolean;
  },
  contentHash: string,
): Promise<void> {
  if (
    request.expectedPackageDigest === undefined &&
    request.committedPackageUploadId === undefined &&
    !request.detachPackage
  ) {
    return;
  }
  await applyCapabilityPackageAttachment(tx, {
    owner: { kind: 'agent', subjectId: agentId },
    ownerUserId,
    ...(request.expectedPackageDigest === undefined
      ? { distributionMode: 'definition_only' as const }
      : {
          distributionMode: 'package' as const,
          expectedDigest: request.expectedPackageDigest,
          contentHash,
        }),
    ...(request.committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId: request.committedPackageUploadId }),
  });
}

function decodeCursor(cursor: string): { updatedAt: Date; id: string } {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      !isRecord(parsed) ||
      typeof parsed.updatedAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      !isUuid(parsed.id)
    ) {
      throw new Error('Invalid cursor');
    }
    const updatedAt = new Date(parsed.updatedAt);
    if (Number.isNaN(updatedAt.getTime())) throw new Error('Invalid cursor');
    return { updatedAt, id: parsed.id };
  } catch {
    throw new AgentServiceError(
      400,
      'cursor must be a valid pagination cursor',
    );
  }
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: updatedAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

async function loadAgent(
  agentId: string,
  client: Pick<Prisma.TransactionClient, 'customAgent'> = prisma,
): Promise<CustomAgentRecord | null> {
  if (!isUuid(agentId)) return null;
  return client.customAgent.findUnique({
    where: { externalId: agentId },
    include: CUSTOM_AGENT_INCLUDE,
  });
}

async function loadLockedAgent(
  tx: Prisma.TransactionClient,
  externalId: string,
) {
  if (!isUuid(externalId)) return null;
  await tx.$executeRaw`SELECT id FROM custom_agents WHERE external_id = ${externalId}::uuid FOR UPDATE`;
  return loadAgent(externalId, tx);
}

async function validateLockedAgentUpdate(
  tx: Prisma.TransactionClient,
  previous: CustomAgentRecord,
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode,
  scopedOwnerRequested: boolean,
  revokingPublicShare: boolean,
  expectedOwner?: LibraryExpectedOwner,
  expectNoPackage?: boolean,
): Promise<void> {
  const current = await loadLockedAgent(tx, previous.externalId);
  if (!current || !canReadSharedResource(user, current, accessMode)) {
    throw new AgentServiceError(404, 'Agent not found');
  }
  if (expectedOwner) {
    const owner = toAgentOwnerApi(current);
    if (owner.type !== expectedOwner.type || owner.id !== expectedOwner.id) {
      throw new AgentServiceError(404, 'Agent not found');
    }
  }
  if (!canManageSharedResource(user, current, accessMode)) {
    throw new AgentServiceError(
      403,
      'You do not have permission to modify this agent',
    );
  }
  if (expectNoPackage && current.packageLink) {
    throw new AgentServiceError(409, LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE);
  }
  if (
    current.contentHash !== previous.contentHash ||
    current.ownerType !== previous.ownerType ||
    (current.ownerUserId ?? null) !== (previous.ownerUserId ?? null) ||
    (current.ownerOrganizationTeamId ?? null) !==
      (previous.ownerOrganizationTeamId ?? null) ||
    (current.ownerOrganizationId ?? null) !==
      (previous.ownerOrganizationId ?? null)
  ) {
    throw new AgentServiceError(409, 'Agent has changed since it was loaded');
  }
  if (scopedOwnerRequested && current.publicShare && !revokingPublicShare) {
    throw new AgentServiceError(
      409,
      'Revoke the public link before changing the sharing audience.',
    );
  }
}

export async function listSharedAgents(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams,
  accessMode: ResourceAccessMode = 'standard',
) {
  const limit = parseLimit(searchParams.get('limit'));
  const query = searchParams.get('q')?.trim() || undefined;
  const createdByValue = searchParams.get('createdBy')?.trim();
  const createdBy =
    createdByValue === 'me' || createdByValue === 'anyone'
      ? createdByValue
      : undefined;
  if (createdByValue && !createdBy) {
    throw new AgentServiceError(400, 'createdBy must be "me" or "anyone"');
  }
  const cursor = searchParams.get('cursor')
    ? decodeCursor(searchParams.get('cursor')!)
    : null;
  // Shared lists hide private-only rows (USER-owned with no public link):
  // `private` is a storage value, not an audience. Admin inventory still
  // sees every row, including those left behind by Remove public link.
  const whereClauses: object[] =
    accessMode === 'admin'
      ? []
      : [
          {
            OR: [
              { ownerType: { not: 'USER' } },
              { publicShare: { isNot: null } },
            ],
          },
        ];
  // Scope is an additional predicate, never a replacement for visibility.
  const shareScope = searchParams.get('shareScope');
  if (shareScope === 'private') {
    whereClauses.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = parseOptionalUuid(
      searchParams.get('organizationId'),
      'organizationId',
    );
    if (!organizationId)
      throw new AgentServiceError(400, 'organizationId is required');
    whereClauses.push({
      OR: [
        {
          ownerType: 'ORGANIZATION',
          ownerOrganization: { externalId: organizationId },
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeam: {
            organization: { externalId: organizationId },
          },
        },
      ],
    });
  } else if (shareScope !== null) {
    throw new AgentServiceError(400, 'Invalid agent inventory scope');
  }

  if (query) {
    whereClauses.push({
      OR: [
        { name: { contains: query, mode: QUERY_MODE_INSENSITIVE } },
        { modelId: { contains: query, mode: QUERY_MODE_INSENSITIVE } },
      ],
    });
  }
  if (createdBy === 'me') whereClauses.push({ createdByUserId: user.id });
  if (cursor) {
    whereClauses.push({
      OR: [
        { updatedAt: { lt: cursor.updatedAt } },
        {
          AND: [
            { updatedAt: cursor.updatedAt },
            { externalId: { lt: cursor.id } },
          ],
        },
      ],
    });
  }
  const visibilityWhere = buildCustomAgentVisibilityWhere(user, accessMode);
  if (visibilityWhere) whereClauses.push(visibilityWhere);
  const agents = await prisma.customAgent.findMany({
    where: whereClauses.length > 0 ? { AND: whereClauses } : undefined,
    include: CUSTOM_AGENT_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });
  const page = agents.slice(0, limit);
  const last = page[page.length - 1];
  return {
    agents: page.map((agent) => toSharedAgentSummary(agent, user, accessMode)),
    nextCursor:
      agents.length > limit && last
        ? encodeCursor(last.updatedAt, last.externalId)
        : undefined,
  };
}

export async function createSharedAgent(
  user: CurrentCanopyApiUser,
  bodyText: string,
  options: { clientPackageVersion?: number | null } & LibraryCreateOptions = {},
) {
  const createRequest = parseCreateRequestBody(bodyText);
  const parsedAgent = parseSharedAgent(createRequest.agent);
  const ownerData = await resolveSharedResourceOwnerForCreate(
    user,
    createRequest,
  );
  const createdExternalId = await prisma.$transaction(async (tx) => {
    const created = await tx.customAgent.create({
      data: {
        name: parsedAgent.agent.name,
        modelId: parsedAgent.agent.id,
        baseModel: parsedAgent.agent.baseModel,
        rawAgent: parsedAgent.agent as unknown as Prisma.InputJsonValue,
        contentHash: parsedAgent.contentHash,
        createdByUserId: user.id,
        sharedByUserId: sharedByUserIdForCreate(ownerData, user.id),
        ...ownerData,
      },
    });
    await tx.customAgentRevision.create({
      data: buildAgentRevisionCreateData({
        agentId: created.id,
        savedByUser: user,
        action: 'CREATE',
        oldAgent: null,
        newAgent: parsedAgent.agent,
      }),
    });
    await attachAgentCapabilityPackage(
      tx,
      created.id,
      user.id,
      createRequest,
      parsedAgent.contentHash,
    );
    if (options.onCommit !== undefined) {
      await options.onCommit(tx, {
        kind: 'library_agent',
        externalId: created.externalId,
      });
    }
    return created.externalId;
  });
  const agent = await loadAgent(createdExternalId);
  if (!agent) {
    throw new AgentServiceError(500, 'Created Agent could not be loaded');
  }
  recordAgentScopedShareEvent('PUBLISHED', agent, user.id);
  return toSharedAgentDetail(agent, user, 'standard', options);
}

export async function getSharedAgent(
  user: CurrentCanopyApiUser,
  agentId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: {
    clientPackageVersion?: number | null;
    readerVersion?: number;
  } = {},
) {
  const agent = await loadAgent(agentId);
  if (!agent || !canReadSharedResource(user, agent, accessMode)) {
    throw new AgentServiceError(404, 'Agent not found');
  }
  return toSharedAgentDetail(agent, user, accessMode, options);
}

export async function updateSharedAgent(
  user: CurrentCanopyApiUser,
  agentId: string,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
  detailOptions: { clientPackageVersion?: number | null } = {},
  options: LibraryUpdateOptions = {},
) {
  const agent = await loadAgent(agentId);
  if (!agent || !canReadSharedResource(user, agent, accessMode)) {
    throw new AgentServiceError(404, 'Agent not found');
  }
  if (!canManageSharedResource(user, agent, accessMode)) {
    throw new AgentServiceError(
      403,
      'You do not have permission to modify this Agent',
    );
  }
  const updateRequest = parseUpdateRequestBody(bodyText);
  if (
    updateRequest.expectedContentHash !== undefined &&
    updateRequest.expectedContentHash !== agent.contentHash
  ) {
    throw new AgentServiceError(409, 'Agent has changed since it was loaded');
  }
  const parsedAgent = parseSharedAgent(updateRequest.agent);
  // A body that omits `shareScope` reuses the stored owner. A team- or
  // org-owned row whose backing org is missing is corrupt and fails closed
  // with the uniform not-found error.
  if (
    updateRequest.shareScope === undefined &&
    existingSharedResourceOwnerOrg(agent).kind === 'unresolvable'
  ) {
    throw new AgentServiceError(404, 'Agent not found');
  }
  const ownerData =
    options.expectedOwner || updateRequest.shareScope === undefined
      ? undefined
      : await resolveSharedResourceOwnerForCreate(
          user,
          {
            shareScope: updateRequest.shareScope,
            teamId: updateRequest.teamId,
            organizationId: updateRequest.organizationId,
          },
          accessMode,
        );
  const contentChanged = parsedAgent.contentHash !== agent.contentHash;
  const packageRequest =
    contentChanged &&
    updateRequest.expectedPackageDigest === undefined &&
    updateRequest.committedPackageUploadId === undefined &&
    !updateRequest.detachPackage
      ? { ...updateRequest, detachPackage: true }
      : updateRequest;
  if (
    !contentChanged &&
    ownerData === undefined &&
    updateRequest.revokePublicShare === undefined
  ) {
    await prisma.$transaction(async (tx) => {
      await validateLockedAgentUpdate(
        tx,
        agent,
        user,
        accessMode,
        false,
        false,
        options.expectedOwner,
        options.expectNoPackage,
      );

      const written = await tx.customAgent.updateMany({
        where: { id: agent.id, contentHash: agent.contentHash },
        // CAN-10044 rule V3: the hash leaves plugin pins out, so the same
        // hash can still carry new pins; they are written under the lock.
        data: { rawAgent: requirePrismaInputJsonValue(parsedAgent.agent) },
      });
      if (written.count === 0) {
        throw new AgentServiceError(
          409,
          'Agent has changed since it was loaded',
        );
      }
      await attachAgentCapabilityPackage(
        tx,
        agent.id,
        user.id,
        packageRequest,
        parsedAgent.contentHash,
      );
    });
    const relinked = await loadAgent(agentId);
    return toSharedAgentDetail(
      relinked ?? agent,
      user,
      accessMode,
      detailOptions,
    );
  }
  const oldAgent = agent.rawAgent as unknown as typeof parsedAgent.agent;
  const updatedExternalId = await prisma.$transaction(async (tx) => {
    await validateLockedAgentUpdate(
      tx,
      agent,
      user,
      accessMode,
      ownerData !== undefined && ownerData.ownerType !== 'USER',
      updateRequest.revokePublicShare !== undefined,
      options.expectedOwner,
      options.expectNoPackage,
    );

    const written = await tx.customAgent.updateMany({
      where: { id: agent.id, contentHash: agent.contentHash },
      data: {
        ...(contentChanged
          ? {
              name: parsedAgent.agent.name,
              modelId: parsedAgent.agent.id,
              baseModel: parsedAgent.agent.baseModel,
              rawAgent: parsedAgent.agent as unknown as Prisma.InputJsonValue,
              contentHash: parsedAgent.contentHash,
            }
          : // CAN-10044 rule V3: pins alone may have changed.
            { rawAgent: requirePrismaInputJsonValue(parsedAgent.agent) }),
        ...(ownerData ?? {}),
        ...sharedByUserIdUpdate(agent, ownerData, user.id),
      },
    });
    if (written.count === 0) {
      throw new AgentServiceError(409, 'Agent has changed since it was loaded');
    }
    if (updateRequest.revokePublicShare) {
      const revoked = await tx.customAgentPublicShare.deleteMany({
        where: {
          agentId: agent.id,
          externalId: updateRequest.revokePublicShare.externalId,
          updatedAt: updateRequest.revokePublicShare.updatedAt,
        },
      });
      if (revoked.count === 0) {
        throw new AgentServiceError(
          409,
          'The public link changed before it could be revoked. Refresh and try again.',
        );
      }
    }
    if (contentChanged) {
      await tx.customAgentRevision.create({
        data: buildAgentRevisionCreateData({
          agentId: agent.id,
          savedByUser: user,
          action: 'UPDATE',
          oldAgent,
          newAgent: parsedAgent.agent,
        }),
      });
    }
    await attachAgentCapabilityPackage(
      tx,
      agent.id,
      user.id,
      packageRequest,
      parsedAgent.contentHash,
    );
    return agent.externalId;
  });
  const updated = await loadAgent(updatedExternalId);
  if (!updated) {
    throw new AgentServiceError(500, 'Updated Agent could not be loaded');
  }
  if (updateRequest.revokePublicShare) {
    recordAgentPublicShareEvent(
      'REVOKED',
      updateRequest.revokePublicShare.externalId,
      user.id,
    );
  }
  recordAgentOwnerTransition(agent, updated, user.id);
  // A revision row is written exactly when the content changed.
  const ownerType = (ownerData ?? agent).ownerType;
  if (
    contentChanged &&
    (ownerType === 'TEAM' || ownerType === 'ORGANIZATION')
  ) {
    scheduleAgentUpdateNotification(
      agent.id,
      parsedAgent.contentHash,
      user.id,
      'revision',
    );
  }
  return toSharedAgentDetail(updated, user, accessMode, detailOptions);
}

export async function deleteSharedAgent(
  user: CurrentCanopyApiUser,
  agentId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryDeleteOptions = {},
): Promise<void> {
  let deletedAgent: CustomAgentRecord;
  const expectedOwner = options.expectedOwner;
  try {
    if (expectedOwner !== undefined) {
      deletedAgent = await prisma.$transaction(async (tx) => {
        const current = await loadLockedAgent(tx, agentId);
        if (!current || !canReadSharedResource(user, current, accessMode)) {
          throw new AgentServiceError(404, 'Agent not found');
        }
        const owner = toAgentOwnerApi(current);
        if (
          owner.type !== expectedOwner.type ||
          owner.id !== expectedOwner.id
        ) {
          throw new AgentServiceError(404, 'Agent not found');
        }
        if (!canManageSharedResource(user, current, accessMode)) {
          throw new AgentServiceError(
            403,
            'You do not have permission to modify this Agent',
          );
        }
        await tx.customAgent.delete({ where: { id: current.id } });
        return current;
      });
    } else {
      const agent = await loadAgent(agentId);
      if (!agent || !canReadSharedResource(user, agent, accessMode)) {
        throw new AgentServiceError(404, 'Agent not found');
      }
      if (!canManageSharedResource(user, agent, accessMode)) {
        throw new AgentServiceError(
          403,
          'You do not have permission to modify this Agent',
        );
      }
      await prisma.customAgent.delete({ where: { id: agent.id } });
      deletedAgent = agent;
    }
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      throw new AgentServiceError(409, 'Agent is in use and cannot be deleted');
    }
    throw error;
  }
  recordAgentScopedShareEvent('REVOKED', deletedAgent, user.id);
}

function requireMutableAgent(
  user: CurrentCanopyApiUser,
  agent: CustomAgentRecord | null,
  accessMode: ResourceAccessMode,
): CustomAgentRecord {
  if (!agent || !canReadSharedResource(user, agent, accessMode)) {
    throw new AgentServiceError(404, 'Agent not found');
  }
  if (!canMutateSharedResource(user, agent, accessMode)) {
    throw new AgentServiceError(
      403,
      'You do not have permission to modify this Agent',
    );
  }
  return agent;
}

async function canAdminRevokeOffboardedAgentShare(
  user: CurrentCanopyApiUser,
  agent: CustomAgentRecord,
): Promise<boolean> {
  const organizationId =
    agent.ownerType === 'TEAM'
      ? agent.ownerOrganizationTeam?.organizationId
      : agent.ownerType === 'ORGANIZATION'
        ? agent.ownerOrganizationId
        : null;
  if (organizationId == null) return false;

  const [actorMembership, creatorMembership] = await Promise.all([
    prisma.organizationUser.findUnique({
      where: {
        organizationId_userId: {
          organizationId,
          userId: user.id,
        },
      },
      select: { role: true },
    }),
    prisma.organizationUser.findUnique({
      where: {
        organizationId_userId: {
          organizationId,
          userId: agent.createdByUserId,
        },
      },
      select: { userId: true },
    }),
  ]);

  return (
    (actorMembership?.role === 'OWNER' || actorMembership?.role === 'ADMIN') &&
    creatorMembership === null
  );
}

export async function publishAgentPublicShare(
  user: CurrentCanopyApiUser,
  agentId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedAgentPublicShareInfo> {
  const publication = await prisma.$transaction(async (tx) => {
    const agent = requireMutableAgent(
      user,
      await loadLockedAgent(tx, agentId),
      accessMode,
    );
    if (agent.ownerType !== 'USER') {
      throw new AgentServiceError(
        409,
        'Move this agent to Private before publishing its public link.',
      );
    }
    const pinnedAgent = requirePrismaInputJsonValue(agent.rawAgent);
    const row = await tx.customAgentPublicShare.upsert({
      where: { agentId: agent.id },
      create: {
        agentId: agent.id,
        pinnedAgent,
        pinnedContentHash: agent.contentHash,
        pinnedName: agent.name,
        pinnedBaseModel: agent.baseModel,
        publishedByUserId: user.id,
      },
      update: {
        pinnedAgent,
        pinnedContentHash: agent.contentHash,
        pinnedName: agent.name,
        pinnedBaseModel: agent.baseModel,
        publishedByUserId: user.id,
      },
    });
    if (agent.packageLink !== undefined) {
      await pinCapabilityPackageForPublicShare(
        tx,
        { kind: 'agent', publicShareId: row.id },
        agent.packageLink?.packageId ?? null,
      );
    }
    return {
      share: row,
      publishedAgentId: agent.id,
      itemExternalId: agent.externalId,
      priorPinnedHash: agent.publicShare?.pinnedContentHash ?? null,
    };
  });
  const { share, publishedAgentId, priorPinnedHash, itemExternalId } =
    publication;
  recordAgentPublicShareEvent('PUBLISHED', share.externalId, user.id);
  if (share.pinnedContentHash !== priorPinnedHash) {
    scheduleAgentUpdateNotification(
      publishedAgentId,
      share.pinnedContentHash,
      user.id,
      'public-pin',
    );
  }
  return {
    externalId: share.externalId,
    pinnedContentHash: share.pinnedContentHash,
    upToDate: true,
    sharePath: agentSharePath(itemExternalId),
    createdAt: share.createdAt.toISOString(),
    updatedAt: share.updatedAt.toISOString(),
  };
}

export async function revokeAgentPublicShare(
  user: CurrentCanopyApiUser,
  agentId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<void> {
  const agent = await loadAgent(agentId);
  if (!agent) {
    throw new AgentServiceError(404, 'Agent not found');
  }
  if (!canMutateSharedResource(user, agent, accessMode)) {
    const canAdminRevoke = await canAdminRevokeOffboardedAgentShare(
      user,
      agent,
    );
    if (!canAdminRevoke) {
      if (!canReadSharedResource(user, agent, accessMode)) {
        throw new AgentServiceError(404, 'Agent not found');
      }
      throw new AgentServiceError(
        403,
        'You do not have permission to modify this Agent',
      );
    }
  }
  const deleted = await prisma.customAgentPublicShare.deleteMany({
    where: { agentId: agent.id },
  });
  if (deleted.count > 0) {
    recordAgentPublicShareEvent(
      'REVOKED',
      agent.publicShare?.externalId ?? agent.externalId,
      user.id,
    );
  }
}

export async function getPublicAgentDetail(
  externalId: string,
  options: {
    clientPackageVersion?: number | null;
    /** CAN-10044 P3: what the request said it reads; 1 when it didn't. */
    readerVersion?: number;
  } = {},
): Promise<{ itemId: string; snapshot: PublicAgentShareSnapshot } | null> {
  if (!isUuid(externalId)) return null;
  const id = externalId.toLowerCase();
  const select = {
    agent: { select: { externalId: true } },
    externalId: true,
    pinnedAgent: true,
    pinnedContentHash: true,
    updatedAt: true,
    packageLink: {
      select: {
        package: { select: { digest: true, manifest: true } },
      },
    },
    publishedByUser: {
      select: {
        publicProfile: { select: { username: true, enabled: true } },
      },
    },
  } as const;
  const [legacy, canonical] = await Promise.all([
    prisma.customAgentPublicShare.findFirst({
      where: { externalId: id, agent: LIVE_OWNER_ORGANIZATION_FILTER },
      select,
    }),
    prisma.customAgentPublicShare.findFirst({
      where: { agent: { ...LIVE_OWNER_ORGANIZATION_FILTER, externalId: id } },
      select,
    }),
  ]);
  // UUIDs are unique within each table, not across the item and snapshot tables.
  // Refuse ambiguity instead of allowing an ID to select another item's content.
  if (
    legacy &&
    canonical &&
    legacy.agent.externalId !== canonical.agent.externalId
  )
    return null;
  const share = legacy ?? canonical;
  if (!share) return null;
  let parsed;
  try {
    // CAN-10044 P3: plugin pins only to a reader of them (the desktop's
    // public import); the hash leaves them out either way.
    parsed = parseSharedAgent(share.pinnedAgent);
  } catch {
    return null;
  }
  const profile = share.publishedByUser?.publicProfile;
  const packageSummary = toPipelinePackageSummary(share.packageLink);
  const packageReadable =
    packageSummary !== undefined &&
    options.clientPackageVersion !== null &&
    (options.clientPackageVersion === undefined ||
      options.clientPackageVersion >=
        requiredPipelinePackageClientVersion(
          share.packageLink?.package.manifest,
        ));
  const snapshot: PublicAgentShareSnapshot = {
    entity: 'agent',
    externalId: share.externalId,
    agent: servedAgentDocument(parsed.agent, options.readerVersion ?? 1),
    contentHash: share.pinnedContentHash,
    distributionMode: packageReadable ? 'package' : 'definition_only',
    ...(packageReadable ? { package: packageSummary } : {}),
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };

  return { itemId: share.agent.externalId, snapshot };
}

export function serializeAgentError(error: unknown): Response | null {
  if (error instanceof AgentServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof AgentParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  const packageError = pipelinePackageRouteError(error);
  if (packageError) return packageError;
  return null;
}

/** Snapshot API keeps the public-share row ID and package negotiation unchanged. */
export async function getPublicAgentShare(
  externalId: string,
  options: {
    clientPackageVersion?: number | null;
    /** CAN-10044 P3: what the request said it reads; 1 when it didn't. */
    readerVersion?: number;
  } = {},
): Promise<PublicAgentShareSnapshot | null> {
  return (await getPublicAgentDetail(externalId, options))?.snapshot ?? null;
}
