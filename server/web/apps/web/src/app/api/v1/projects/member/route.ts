import type { CreateMemberOrgProjectRequest } from '@canopy/protocol/org-projects';
import { v1Route } from '@/lib/observability/api-route';
import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import {
  bearerErrorResponse,
  jsonError,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { createMemberOrgProject } from '@/lib/tracked-workspaces/member-org-projects';
import { isUuid } from '@/lib/uuid';

function parseRequest(value: unknown): CreateMemberOrgProjectRequest | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('organizationId' in value) ||
    typeof value.organizationId !== 'string' ||
    !isUuid(value.organizationId) ||
    !('kind' in value) ||
    !('name' in value) ||
    typeof value.name !== 'string' ||
    ('creationKey' in value &&
      (typeof value.creationKey !== 'string' ||
        value.creationKey.length === 0 ||
        value.creationKey.length > 128)) ||
    ('privateMemory' in value && typeof value.privateMemory !== 'boolean')
  ) {
    return null;
  }
  const privateMemory =
    'privateMemory' in value && typeof value.privateMemory === 'boolean'
      ? value.privateMemory
      : undefined;
  if (value.kind === 'COWORK') {
    return {
      organizationId: value.organizationId,
      ...('creationKey' in value && typeof value.creationKey === 'string'
        ? { creationKey: value.creationKey }
        : {}),
      kind: value.kind,
      name: value.name,
      ...(privateMemory !== undefined ? { privateMemory } : {}),
    };
  }
  if (value.kind !== 'CODE' || !('repository' in value)) return null;
  if (value.repository === null) {
    return {
      organizationId: value.organizationId,
      ...('creationKey' in value && typeof value.creationKey === 'string'
        ? { creationKey: value.creationKey }
        : {}),
      kind: value.kind,
      name: value.name,
      ...(privateMemory !== undefined ? { privateMemory } : {}),
      repository: null,
    };
  }
  if (
    typeof value.repository !== 'object' ||
    !('host' in value.repository) ||
    value.repository.host !== 'github.com' ||
    !('owner' in value.repository) ||
    typeof value.repository.owner !== 'string' ||
    value.repository.owner.trim().length === 0 ||
    !('name' in value.repository) ||
    typeof value.repository.name !== 'string' ||
    value.repository.name.trim().length === 0
  ) {
    return null;
  }
  return {
    organizationId: value.organizationId,
    ...('creationKey' in value && typeof value.creationKey === 'string'
      ? { creationKey: value.creationKey }
      : {}),
    kind: value.kind,
    name: value.name,
    ...(privateMemory !== undefined ? { privateMemory } : {}),
    repository: {
      host: value.repository.host,
      owner: value.repository.owner,
      name: value.repository.name,
    },
  };
}

export const POST = v1Route(
  'projects/member',
  async (request: Request): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request);
    if (!auth.ok) return auth.response;
    if (auth.user.isAnonymous || auth.user.isServiceAccount) {
      return jsonError(403, 'This account cannot create member projects');
    }

    const rateLimit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'member-project-create',
    );
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsed = parseRequest(body.value);
    if (!parsed) {
      return jsonError(
        400,
        'organizationId, kind, name, or repository is invalid',
      );
    }

    try {
      return Response.json(
        await createMemberOrgProject(auth.user, parsed.organizationId, parsed),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
