import type { CreateMemberMultiRepoOrgProjectRequest } from '@canopy/protocol/org-projects';
import { v1Route } from '@/lib/observability/api-route';
import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import {
  bearerErrorResponse,
  jsonError,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { createMemberMultiRepoOrgProject } from '@/lib/tracked-workspaces/member-multi-repo-org-projects';
import { isUuid } from '@/lib/uuid';

/** Shape only; the service validates values and authorizes every project. */
function parseRequest(
  value: unknown,
): CreateMemberMultiRepoOrgProjectRequest | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('organizationId' in value) ||
    typeof value.organizationId !== 'string' ||
    !isUuid(value.organizationId) ||
    !('name' in value) ||
    typeof value.name !== 'string' ||
    !('localWorkspaceId' in value) ||
    typeof value.localWorkspaceId !== 'string' ||
    !('repositoryProjectIds' in value) ||
    !Array.isArray(value.repositoryProjectIds) ||
    ('privateMemory' in value && typeof value.privateMemory !== 'boolean')
  ) {
    return null;
  }
  const privateMemory =
    'privateMemory' in value && typeof value.privateMemory === 'boolean'
      ? value.privateMemory
      : undefined;
  const repositoryProjectIds: string[] = [];
  for (const id of value.repositoryProjectIds) {
    if (typeof id !== 'string') return null;
    repositoryProjectIds.push(id);
  }
  return {
    organizationId: value.organizationId,
    name: value.name,
    localWorkspaceId: value.localWorkspaceId,
    repositoryProjectIds,
    ...(privateMemory !== undefined ? { privateMemory } : {}),
  };
}

/**
 * CAN-3532: the member's private multi-repository organization project for
 * one of their Personal multi-repo projects, which the desktop converts in
 * place. Every repository must be one the organization already holds.
 */
export const POST = v1Route(
  'projects/member/multi-repo',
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
        'organizationId must be a UUID, name and localWorkspaceId must be strings, and repositoryProjectIds must list project ids',
      );
    }

    try {
      return Response.json(
        await createMemberMultiRepoOrgProject(auth.user, parsed),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
