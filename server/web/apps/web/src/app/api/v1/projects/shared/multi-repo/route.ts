import { parseCreateSharedMultiRepoOrgProjectRequest } from '@canopy/protocol/org-projects';
import { v1Route } from '@/lib/observability/api-route';
import { isCanopyOrgProjectsEnabledForApiUser } from '@/lib/feature-flags/org-projects';
import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import {
  bearerErrorResponse,
  jsonError,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { createSharedMultiRepoOrgProject } from '@/lib/tracked-workspaces/shared-multi-repo-org-projects';

export const POST = v1Route(
  'projects/shared/multi-repo',
  async (request: Request): Promise<Response> => {
    // Authenticate even with rollout off: a committed key remains replayable.
    const auth = await requireOrgProjectsApiUser(request, { growth: false });
    if (!auth.ok) return auth.response;
    if (auth.user.isAnonymous || auth.user.isServiceAccount)
      return jsonError(403, 'This account cannot create shared projects');
    const limit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'shared-multi-repo-create',
    );
    if (limit.limited)
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(limit.retryAfterSeconds) },
        },
      );
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsed = parseCreateSharedMultiRepoOrgProjectRequest(body.value);
    if (!parsed)
      return jsonError(400, 'Invalid shared multi-repo creation request');
    try {
      return Response.json(
        await createSharedMultiRepoOrgProject(auth.user, parsed, {
          allowCreation: await isCanopyOrgProjectsEnabledForApiUser(auth.user),
        }),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
