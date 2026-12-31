import {
  MODEL_LIBRARY_PROTOCOL_HEADER,
  MODEL_LIBRARY_PROTOCOL_VERSION,
} from '@canopy/protocol/models';
import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';
import { loadApiKeyCaller, loadProxyAuthKey } from '@/lib/llm-proxy/proxy-auth';
import {
  CANOPY_API_KEY_PREFIX,
  getBearerToken,
  hashApiKey,
  parseApiKeyScopes,
  type CanopyApiKeyScope,
} from '@/lib/api-keys';
import type { UserApiKeySource } from '@/lib/api-keys';
import { loggerFor } from '@/lib/logger';
import {
  BEARER_AUTH_THROTTLED_ERROR,
  checkBearerAuthFailureLimit,
  createSharedBearerLookup,
  recordBearerAuthFailure,
  recordBearerAuthSuccess,
} from '@/lib/auth/bearer-auth-failure-limit';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import type { Prisma } from '../../generated/client';

export interface CurrentCanopyApiUser {
  apiKeyId: number;
  apiKeySource: UserApiKeySource;
  modelLibraryProtocolVersion?: typeof MODEL_LIBRARY_PROTOCOL_VERSION;
  id: number;
  externalId: string;
  name: string;
  email: string;
  image: string | null;
  role: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
  status: 'PENDING' | 'ACTIVE' | 'INACTIVE';
  isAnonymous: boolean;
  isServiceAccount: boolean;
  personalOrganizationId: number | null;
  personalOrganizationExternalId: string | null;
  organizationIds: number[];
  organizationManagementIds?: readonly number[];
  organizationTeamIds: number[];
  organizationExternalIds: string[];
  organizationTeamExternalIds: string[];
  sessionToken?: {
    tokenHash: string;
    coreSessionId: string | null;
    spentCredits: string;
    ceilingCredits: string | null;
  };
}

export { parseApiKeyScopes, type CanopyApiKeyScope } from '@/lib/api-keys';

export interface CanopyApiAuthOptions {
  requiredScope?: CanopyApiKeyScope;
  requireExplicitScope?: boolean;
  fresh?: boolean;
}

export type ResourceAccessMode = 'standard' | 'admin';

export interface OrganizationMembershipRef {
  id: number;
  externalId: string;
}

export function organizationMemberships(
  user: Pick<
    CurrentCanopyApiUser,
    'organizationIds' | 'organizationExternalIds'
  >,
): OrganizationMembershipRef[] {
  const refs: OrganizationMembershipRef[] = [];
  const count = Math.min(
    user.organizationIds.length,
    user.organizationExternalIds.length,
  );
  for (let index = 0; index < count; index += 1) {
    const id = user.organizationIds[index];
    const externalId = user.organizationExternalIds[index];
    if (id === undefined || externalId === undefined) continue;
    refs.push({ id, externalId });
  }
  return refs;
}

const logger = loggerFor('canopy-api-auth');

const API_KEY_LAST_USED_INTERVAL_MS = 5 * 60_000;
const MAX_API_KEY_USAGE_WRITES = 2;
const apiKeyUsageWritesInFlight = new Set<number>();

async function recordApiKeyUse(
  apiKeyId: number,
  lastUsedAt: Date | null,
): Promise<void> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - API_KEY_LAST_USED_INTERVAL_MS);
  if (lastUsedAt !== null && lastUsedAt >= staleBefore) return;
  if (
    apiKeyUsageWritesInFlight.has(apiKeyId) ||
    apiKeyUsageWritesInFlight.size >= MAX_API_KEY_USAGE_WRITES
  ) {
    return;
  }

  apiKeyUsageWritesInFlight.add(apiKeyId);
  try {
    await prisma.userApiKey.updateMany({
      where: {
        id: apiKeyId,
        OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: staleBefore } }],
      },
      data: { lastUsedAt: now },
    });
  } catch (error) {
    logger.error('Failed to update lastUsedAt for API key', { error });
  } finally {
    apiKeyUsageWritesInFlight.delete(apiKeyId);
  }
}

type ApiKeyLookup = Awaited<ReturnType<typeof loadApiKeyCaller>>;
type ProxyKeyLookup = Awaited<ReturnType<typeof loadProxyAuthKey>>;

const apiKeyLookup = createSharedBearerLookup<ApiKeyLookup>();
const proxyKeyLookup = createSharedBearerLookup<ProxyKeyLookup>();

type CanopyApiUserResult =
  | { ok: true; user: CurrentCanopyApiUser }
  | { ok: false; status: 401 | 403; error: string }
  | { ok: false; status: 429; error: string; retryAfterSeconds: number };

const apiUserByRequest = new WeakMap<Request, Promise<CanopyApiUserResult>>();

export function getCurrentCanopyApiUser(
  request: Request,
  options: CanopyApiAuthOptions = {},
): Promise<CanopyApiUserResult> {
  if (options.fresh === true)
    return resolveCurrentCanopyApiUser(
      new Request(request.url, { headers: request.headers }),
      options,
    );
  if (
    options.requiredScope !== undefined ||
    options.requireExplicitScope !== undefined
  )
    return resolveCurrentCanopyApiUser(request, options);
  const memoized = apiUserByRequest.get(request);
  if (memoized) return memoized;
  const pending = resolveCurrentCanopyApiUser(request, options);
  apiUserByRequest.set(request, pending);
  return pending;
}

async function resolveCurrentCanopyApiUser(
  request: Request,
  options: CanopyApiAuthOptions,
): Promise<CanopyApiUserResult> {
  const token = getBearerToken(request);

  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Missing or malformed Authorization header',
    };
  }

  if (!token.startsWith(CANOPY_API_KEY_PREFIX)) {
    return { ok: false, status: 401, error: 'Invalid API key' };
  }

  const gate = checkBearerAuthFailureLimit(request, token);
  if (gate.limited) {
    return {
      ok: false,
      status: 429,
      error: BEARER_AUTH_THROTTLED_ERROR,
      retryAfterSeconds: gate.retryAfterSeconds,
    };
  }

  const userApiKey =
    options.requiredScope !== undefined
      ? await proxyKeyLookup(gate.attempt, '', () =>
          loadProxyAuthKey(hashApiKey(token)),
        )
      : await apiKeyLookup(gate.attempt, '', () =>
          loadApiKeyCaller(hashApiKey(token)),
        );
  if (!userApiKey) {
    recordBearerAuthFailure(gate.attempt);
    return { ok: false, status: 401, error: 'Invalid API key' };
  }

  if (
    userApiKey.expiresAt !== null &&
    userApiKey.expiresAt !== undefined &&
    userApiKey.expiresAt.getTime() < Date.now()
  ) {
    recordBearerAuthFailure(gate.attempt);
    return { ok: false, status: 401, error: 'API key has expired' };
  }

  recordBearerAuthSuccess(gate.attempt);

  const keyScope = parseApiKeyScopes(userApiKey.scope ?? null);
  if (
    (keyScope === null && options.requireExplicitScope === true) ||
    (keyScope !== null &&
      (options.requiredScope === undefined ||
        !keyScope.has(options.requiredScope)))
  ) {
    return {
      ok: false,
      status: 403,
      error: 'API key is not authorized for this resource',
    };
  }

  if (userApiKey.user.status !== 'ACTIVE') {
    return {
      ok: false,
      status: 403,
      error: 'User account is not active',
    };
  }

  void recordApiKeyUse(userApiKey.id, userApiKey.lastUsedAt);

  let organizationContext = projectUserOrganizationContext(userApiKey.user);
  if (organizationContext.personalOrganizationId === null) {
    const personal = await ensurePersonalOrganization(userApiKey.user);
    if (personal) {
      // personal-org-memberships: authorization -- API authorization and provisioning reloads retain Personal membership.
      const memberships = await prisma.organizationUser.findMany({
        where: {
          userId: userApiKey.user.id,
          organization: { deletedAt: null },
        },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      });
      organizationContext = projectUserOrganizationContext({
        ...userApiKey.user,
        organizationUsers: memberships,
      });
    }
  }

  return {
    ok: true,
    user: {
      apiKeyId: userApiKey.id,
      apiKeySource: userApiKey.source,
      ...(request.headers.get(MODEL_LIBRARY_PROTOCOL_HEADER) ===
      String(MODEL_LIBRARY_PROTOCOL_VERSION)
        ? { modelLibraryProtocolVersion: MODEL_LIBRARY_PROTOCOL_VERSION }
        : {}),
      id: userApiKey.user.id,
      externalId: userApiKey.user.externalId,
      name: userApiKey.user.name,
      email: userApiKey.user.email,
      image: userApiKey.user.image,
      role: userApiKey.user.role,
      status: userApiKey.user.status,
      isAnonymous: userApiKey.user.isAnonymous,
      isServiceAccount: userApiKey.user.isServiceAccount,
      ...organizationContext,
      ...(userApiKey.source === 'COWORK_SESSION'
        ? {
            sessionToken: {
              tokenHash: userApiKey.tokenHash,
              coreSessionId: userApiKey.coreSessionId,
              spentCredits: userApiKey.sessionSpentCredits.toString(),
              ceilingCredits:
                userApiKey.sessionCeilingCredits?.toString() ?? null,
            },
          }
        : {}),
    },
  };
}

export function isGuestPrincipal(
  user: Pick<CurrentCanopyApiUser, 'apiKeySource' | 'isAnonymous'>,
): boolean {
  return user.apiKeySource === 'GUEST' || user.isAnonymous;
}

export function isAdmin(user: CurrentCanopyApiUser): boolean {
  return user.role === 'ADMIN';
}

export function hasAdminResourceAccess(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  return accessMode === 'admin' && isAdmin(user);
}

export function canPublishSharedResource(user: CurrentCanopyApiUser): boolean {
  return user.role === 'DEVELOPER' || user.role === 'ADMIN';
}

export function isOrganizationMember(
  user: CurrentCanopyApiUser,
  organizationId: number,
): boolean {
  return user.organizationIds.includes(organizationId);
}

export function isEffectiveOrganizationTeamUser(
  user: CurrentCanopyApiUser,
  organizationTeam: { id: number; organizationId: number },
): boolean {
  return (
    user.organizationTeamIds.includes(organizationTeam.id) &&
    isOrganizationMember(user, organizationTeam.organizationId)
  );
}

export function canReadPipeline(
  user: CurrentCanopyApiUser,
  pipeline: {
    ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION';
    ownerUserId?: number | null;
    ownerOrganizationTeamId?: number | null;
    ownerOrganizationId?: number | null;
    createdByUserId?: number;
  },
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  if (hasAdminResourceAccess(user, accessMode)) {
    return true;
  }

  const ownerType = pipeline.ownerType ?? 'USER';

  switch (ownerType) {
    case 'USER':
      return (pipeline.ownerUserId ?? pipeline.createdByUserId) === user.id;
    case 'TEAM':
      return (
        pipeline.ownerOrganizationTeamId != null &&
        user.organizationTeamIds.includes(pipeline.ownerOrganizationTeamId)
      );
    case 'ORGANIZATION':
      return (
        pipeline.ownerOrganizationId != null &&
        user.organizationIds.includes(pipeline.ownerOrganizationId)
      );
  }
}

export function canMutatePipeline(
  user: CurrentCanopyApiUser,
  pipeline: {
    ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION';
    ownerUserId?: number | null;
    ownerOrganizationTeamId?: number | null;
    ownerOrganizationId?: number | null;
    createdByUserId?: number;
  },
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  if (hasAdminResourceAccess(user, accessMode)) {
    return true;
  }

  return (
    (pipeline.ownerUserId ?? pipeline.createdByUserId) === user.id ||
    canManageOrganizationOwnedResource(user, pipeline)
  );
}

export function canManageOrganizationOwnedResource(
  user: CurrentCanopyApiUser,
  resource: {
    ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION';
    ownerOrganizationId?: number | null;
  },
): boolean {
  return (
    resource.ownerType === 'ORGANIZATION' &&
    resource.ownerOrganizationId != null &&
    user.organizationIds.includes(resource.ownerOrganizationId) &&
    user.organizationManagementIds?.includes(resource.ownerOrganizationId) ===
      true
  );
}

export function buildPipelineVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.PipelineWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }

  return {
    OR: [
      { ownerType: 'USER', ownerUserId: user.id },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
      },
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: { in: user.organizationIds },
      },
    ],
  };
}
