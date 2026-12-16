import {
  MODEL_LIBRARY_PROTOCOL_HEADER,
  MODEL_LIBRARY_PROTOCOL_VERSION,
} from '@canopy/protocol/models';
import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';
import { loadProxyAuthKey } from '@/lib/llm-proxy/proxy-auth';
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
  /**
   * Untrusted compatibility claim from the current request. It selects the
   * purchase-gate cohort for a desktop key (CAN-7215) and never grants access.
   */
  modelLibraryProtocolVersion?: typeof MODEL_LIBRARY_PROTOCOL_VERSION;
  id: number;
  externalId: string;
  name: string;
  email: string;
  image: string | null;
  role: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
  status: 'PENDING' | 'ACTIVE' | 'INACTIVE';
  /**
   * `true` for a guest (anonymous) `User`, whichever mint produced it — the
   * desktop `csk_` mint or the browser Better Auth `anonymous` plugin. Kept
   * distinct from `apiKeySource === 'GUEST'`: that only marks a guest-minted
   * API key, so a browser guest (session cookie, no API key) is invisible to
   * it. The capability trim reads both.
   */
  isAnonymous: boolean;
  isServiceAccount: boolean;
  personalOrganizationId: number | null;
  personalOrganizationExternalId: string | null;
  organizationIds: number[];
  /** Live OWNER/ADMIN memberships. Absent projections grant no org management. */
  organizationManagementIds?: readonly number[];
  organizationTeamIds: number[];
  organizationExternalIds: string[];
  organizationTeamExternalIds: string[];
  /** Present only for short-lived cowork credentials. Never exposed on the wire. */
  sessionToken?: {
    tokenHash: string;
    coreSessionId: string | null;
    spentCredits: string;
    ceilingCredits: string | null;
  };
}

export { parseApiKeyScopes, type CanopyApiKeyScope } from '@/lib/api-keys';

export interface CanopyApiAuthOptions {
  /** A scoped key is accepted only when the required scope is in its set. */
  requiredScope?: CanopyApiKeyScope;
  /**
   * Also refuse a legacy unscoped (full-access) key, so only a key minted
   * with `requiredScope` reaches the route.
   */
  requireExplicitScope?: boolean;
  /**
   * Resolve again instead of reusing this request's result, so a long-lived
   * stream's recheck sees a revoked key or a changed membership.
   */
  fresh?: boolean;
}

/**
 * Resource authorization is scoped by the API entry point, not merely by the
 * caller's global role. Normal product routes use `standard`; dedicated
 * ADMIN-only routes explicitly opt into `admin`.
 */
export type ResourceAccessMode = 'standard' | 'admin';

/** An organization membership as an explicit `(id, externalId)` pair. */
export interface OrganizationMembershipRef {
  id: number;
  externalId: string;
}

/**
 * Zip the positionally-aligned `organizationIds` / `organizationExternalIds`
 * arrays into explicit `(id, externalId)` pairs. Callers should match on this
 * paired structure (e.g. `find` by externalId) instead of computing an index in
 * one array and reading it out of the other — the pairing is asserted once,
 * here, rather than re-derived (and re-trusted) at each call site.
 */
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
// Small on purpose: the pool is for real queries. When admitted writes wait on
// row locks (session debits lock user_api_keys FOR UPDATE), other keys'
// lastUsedAt lags until they finish. That lag is intended for display-only
// metadata; do not raise this to "fix" it.
const MAX_API_KEY_USAGE_WRITES = 2;
const apiKeyUsageWritesInFlight = new Set<number>();

/**
 * lastUsedAt is display-only; one desktop hits the same row on every v1
 * request, so write it at most once per interval. Best-effort metadata must
 * also not queue behind a locked key and fill the pool.
 */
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

  // Reserve before starting the query. Drop overlapping work instead of
  // queueing it: a later authenticated request can refresh this timestamp.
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

function loadApiKeyByTokenHash(tokenHash: string) {
  return prisma.userApiKey.findUnique({
    where: {
      tokenHash,
    },
    include: {
      user: {
        include: {
          // personal-org-memberships: authorization -- API authorization and provisioning reloads retain Personal membership.
          organizationUsers: {
            // Stable, deterministic ordering so the derived organizationIds /
            // organizationExternalIds arrays are consistent across requests and
            // instances (Prisma does not guarantee row order otherwise). This
            // keeps the account response's eligible memory-search org list,
            // and so its deprecated single-org field (the list's first
            // entry), stable for multi-org members.
            orderBy: { organizationId: 'asc' },
            include: {
              organization: {
                select: {
                  externalId: true,
                  personalOwnerUserId: true,
                },
              },
            },
          },
          organizationTeamUsers: {
            include: {
              organizationTeam: {
                select: {
                  id: true,
                  organizationId: true,
                  externalId: true,
                },
              },
            },
          },
        },
      },
    },
  });
}

type ApiKeyLookup = Awaited<ReturnType<typeof loadApiKeyByTokenHash>>;
type ProxyKeyLookup = Awaited<ReturnType<typeof loadProxyAuthKey>>;

/**
 * One key lookup per failed-bearer attempt and loader (CAN-8014). The scoped
 * proxy loader and the full loader select different rows, so a token resolved
 * both ways at once costs one query of each.
 */
const apiKeyLookup = createSharedBearerLookup<ApiKeyLookup>();
const proxyKeyLookup = createSharedBearerLookup<ProxyKeyLookup>();

type CanopyApiUserResult =
  | { ok: true; user: CurrentCanopyApiUser }
  | { ok: false; status: 401 | 403; error: string }
  /**
   * Too many failed bearer attempts from this token or source (CAN-8014),
   * refused before the key lookup. Route wrappers add `Retry-After`.
   */
  | { ok: false; status: 429; error: string; retryAfterSeconds: number };

/**
 * Default-scope resolutions, one per request object. The Portal transport
 * guard authenticates before its handler, which authenticates the same
 * request again; both share one key lookup. Scoped reads are not memoized.
 */
const apiUserByRequest = new WeakMap<Request, Promise<CanopyApiUserResult>>();

export function getCurrentCanopyApiUser(
  request: Request,
  options: CanopyApiAuthOptions = {},
): Promise<CanopyApiUserResult> {
  // The bearer limiter's attempt and the shared key lookup are kept per
  // request too, so a fresh resolution uses a copy; rate limits still apply.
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

  // Every user API key is minted by generateApiKey with this prefix, so any
  // other bearer (a Better Auth session token, an OAuth or cron credential a
  // caller tries here first) can't match a row. Refuse it without a lookup and
  // without counting it, so legitimate non-key bearer traffic never fills the
  // failed-bearer buckets (CAN-8014).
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
          loadApiKeyByTokenHash(hashApiKey(token)),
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

  // The token authenticated. Scope and account-status refusals below are
  // authorization outcomes for a real key, so they never count as failures.
  recordBearerAuthSuccess(gate.attempt);

  // Null is the legacy full-access scope. Any explicitly scoped key is least
  // privilege: ordinary CSK consumers call with no requiredScope and reject it;
  // proxy and agent-action routes opt into their required scope.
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

  // The organization arrays remain positionally aligned because the shared
  // projection maps both from the same ordered organizationUsers list.
  let organizationContext = projectUserOrganizationContext(userApiKey.user);
  if (organizationContext.personalOrganizationId === null) {
    // Fail the authenticated load on provisioning failure; never fabricate an ID.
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

/**
 * Whether a principal is a guest, from EITHER mint path.
 *
 * The two halves are not redundant: the desktop `csk_` mint marks guests with
 * `apiKeySource === 'GUEST'`, while a browser guest (REG-2784) authenticates
 * with a session cookie and has no API key at all — its session bridge
 * synthesizes `apiKeySource: 'MANUAL'`, so the key-source test alone reports it
 * as a full user.
 *
 * Every guest tier/trim decision must go through this one predicate. The
 * account-response trim and the capability-catalog tier previously derived it
 * independently, and the browser-guest half was added to only one of them —
 * which is how a browser guest was served the unrestricted curated MCP catalog
 * while a desktop guest got the popular-only tier.
 */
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

/** Organization roles apply only to resources owned by that organization. */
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
