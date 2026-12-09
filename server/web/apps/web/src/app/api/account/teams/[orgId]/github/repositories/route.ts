import { accountRoute } from '@/lib/observability/api-route';
import {
  GITHUB_REPOSITORY_QUERY_MAX_LENGTH,
  listOrganizationGitHubRepositories,
} from '@/lib/teams/github-repository-picker-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

/** Repository picker for organization admins (CAN-2945). Read-only. */
export const GET = accountRoute(
  'teams/[orgId]/github/repositories',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const query = url.searchParams.get('q') ?? undefined;
    if (
      query !== undefined &&
      query.length > GITHUB_REPOSITORY_QUERY_MAX_LENGTH
    ) {
      return jsonError(
        400,
        `Search with at most ${GITHUB_REPOSITORY_QUERY_MAX_LENGTH} characters.`,
      );
    }

    const { orgId } = await params;
    try {
      const page = await listOrganizationGitHubRepositories(
        authResult.user,
        orgId,
        {
          ...(cursor !== undefined ? { cursor } : {}),
          ...(query !== undefined ? { query } : {}),
        },
      );
      return Response.json(page);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
