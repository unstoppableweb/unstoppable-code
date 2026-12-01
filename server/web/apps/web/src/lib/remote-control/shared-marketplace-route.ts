import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { isCanopySharedCustomAgentsEnabledForBrowserUser } from '@/lib/feature-flags/agents';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { prisma } from '@/lib/prisma';
import { getCurrentSessionUser } from '@/lib/session-user';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { allowedClientOrigins } from '@/lib/backend-api/config';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';

type BrowserUser = Extract<
  Awaited<ReturnType<typeof getCurrentSessionUser>>,
  { ok: true }
>['user'];

async function toApiUser(
  user: BrowserUser,
): Promise<CurrentCanopyApiUser | null> {
  const memberships = await prisma.user.findUnique({
    where: { id: user.id },
    select: {
      // personal-org-memberships: authorization -- Portal catalogs retain Personal resource authorization.
      organizationUsers: {
        where: {
          organization: {
            externalId: { in: user.organizationExternalIds },
          },
        },
        select: {
          organizationId: true,
          role: true,
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        where: {
          organizationTeam: {
            externalId: { in: user.organizationTeamExternalIds },
          },
        },
        select: { organizationTeamId: true },
      },
    },
  });
  if (!memberships) return null;
  const personal = memberships.organizationUsers.find(
    (m) => m.organization.personalOwnerUserId === user.id,
  );
  return {
    personalOrganizationId: personal?.organizationId ?? null,
    personalOrganizationExternalId: personal?.organization.externalId ?? null,
    apiKeyId: 0,
    apiKeySource: 'MANUAL',
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    image: user.image,
    role:
      user.role === 'ADMIN' || user.role === 'DEVELOPER' ? user.role : 'VIEWER',
    status:
      user.status === 'PENDING' || user.status === 'INACTIVE'
        ? user.status
        : 'ACTIVE',
    isAnonymous: user.isAnonymous,
    isServiceAccount: false,
    organizationIds: memberships.organizationUsers.map(
      ({ organizationId }) => organizationId,
    ),
    organizationManagementIds: memberships.organizationUsers
      .filter(({ role }) => role === 'OWNER' || role === 'ADMIN')
      .map(({ organizationId }) => organizationId),
    organizationTeamIds: memberships.organizationTeamUsers.map(
      ({ organizationTeamId }) => organizationTeamId,
    ),
    organizationExternalIds: [...user.organizationExternalIds],
    organizationTeamExternalIds: [...user.organizationTeamExternalIds],
  };
}

export async function sharedMarketplaceAccountRoute(
  request: Request,
  kind:
    | 'skill'
    | 'pipeline'
    | 'collection'
    | 'agent'
    | 'plugin'
    | 'project-template'
    | 'automation',
  read: (user: CurrentCanopyApiUser) => Promise<unknown>,
  options: {
    mutation?: boolean;
    serializeError?: (error: unknown) => Response | null;
  } = {},
): Promise<Response> {
  if (options.mutation) {
    const origin = request.headers.get('origin');
    const trustedOrigin =
      origin !== null &&
      (origin === getRequestOriginFromHeaders(request).origin ||
        allowedClientOrigins().includes(origin));
    if (
      !trustedOrigin &&
      (origin !== null ||
        request.headers.get('sec-fetch-site') === 'cross-site')
    ) {
      return Response.json(
        { error: 'Invalid request origin' },
        { status: 403 },
      );
    }
  }
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (
    !(await isRemoteControlEntitledForBrowserUser(auth.user)) ||
    (kind === 'agent' &&
      !(await isCanopySharedCustomAgentsEnabledForBrowserUser(auth.user)))
  ) {
    return Response.json(
      { error: `${REMOTE_CONTROL_LABEL} is not available.` },
      { status: 404 },
    );
  }
  const apiUser = await toApiUser(auth.user);
  if (!apiUser)
    return Response.json({ error: 'User not found' }, { status: 404 });
  try {
    if (!options.mutation) {
      const createdBy = new URL(request.url).searchParams
        .get('createdBy')
        ?.trim();
      if (createdBy && createdBy !== 'me' && createdBy !== 'anyone') {
        return Response.json(
          { error: 'createdBy must be "me" or "anyone"' },
          { status: 400 },
        );
      }
    }
    const result = await read(apiUser);
    if (result instanceof Response) return result;
    return Response.json(result, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    if (options.serializeError) {
      const response = options.serializeError(error);
      if (response) return response;
      throw error;
    }
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      typeof error.status === 'number' &&
      'message' in error &&
      typeof error.message === 'string'
    ) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
