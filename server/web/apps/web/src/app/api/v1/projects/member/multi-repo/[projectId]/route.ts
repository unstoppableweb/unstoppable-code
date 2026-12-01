import type { UpdateMemberMultiRepoOrgProjectRequest } from '@canopy/protocol/org-projects';
import { v1Route } from '@/lib/observability/api-route';
import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import {
  bearerErrorResponse,
  jsonError,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { updateMemberMultiRepoOrgProjectRepositories } from '@/lib/tracked-workspaces/member-multi-repo-org-projects';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/** Shape only; the service validates values and authorizes every project. */
function parseRequest(
  value: unknown,
): UpdateMemberMultiRepoOrgProjectRequest | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('repositoryProjectIds' in value) ||
    !Array.isArray(value.repositoryProjectIds)
  ) {
    return null;
  }
  const repositoryProjectIds: string[] = [];
  for (const id of value.repositoryProjectIds) {
    if (typeof id !== 'string') return null;
    repositoryProjectIds.push(id);
  }
  return { repositoryProjectIds };
}

/**
 * CAN-3546: replace the repositories of the caller's own member multi-repo
 * project after its local project's repositories changed in settings. Every
 * repository must be one the organization already holds.
 */
export const PATCH = v1Route(
  'projects/member/multi-repo/[projectId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request);
    if (!auth.ok) return auth.response;
    if (auth.user.isAnonymous || auth.user.isServiceAccount) {
      return jsonError(403, 'This account cannot change member projects');
    }

    const rateLimit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'member-project-update',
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
      return jsonError(400, 'repositoryProjectIds must list project ids');
    }

    const { projectId } = await context.params;
    try {
      return Response.json(
        await updateMemberMultiRepoOrgProjectRepositories(
          auth.user,
          projectId,
          parsed,
        ),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
