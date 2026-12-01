import { v1Route } from '@/lib/observability/api-route';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import {
  authorizeExternalAgentsRequest,
  externalAgentsJsonResponse,
  externalAgentsNoStoreRoute,
} from '@/lib/external-agents/http';
import {
  ORGANIZATION_AGENT_CONNECTIONS_DEFAULT_LIMIT,
  organizationAgentConnectionsQuerySchema,
} from '@/lib/external-agents/organization-agents-contract';
import { listOrganizationAgentConnections } from '@/lib/external-agents/organization-agents';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ orgId: string }>;
}

type OrganizationAgentRouteError =
  | 'not_found'
  | 'forbidden'
  | 'invalid_request'
  | 'conflict';

type OrganizationAgentRouteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: OrganizationAgentRouteError };

const STATUS_BY_ERROR: Record<OrganizationAgentRouteError, number> = {
  not_found: 404,
  forbidden: 403,
  invalid_request: 400,
  conflict: 409,
};

function resultResponse<T>(result: OrganizationAgentRouteResult<T>): Response {
  if (result.ok) return externalAgentsJsonResponse(result.value);
  return externalAgentsJsonResponse(
    { error: result.error },
    STATUS_BY_ERROR[result.error],
  );
}

export const GET = externalAgentsNoStoreRoute(
  v1Route(
    'organizations/[orgId]/external-agents',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const { orgId } = await params;
      if (!isCanonicalUuid(orgId)) {
        return externalAgentsJsonResponse({ error: 'not_found' }, 404);
      }

      const searchParams = new URL(request.url).searchParams;
      const cursors = searchParams.getAll('cursor');
      const limits = searchParams.getAll('limit');
      if (cursors.length > 1 || limits.length > 1) {
        return externalAgentsJsonResponse({ error: 'invalid_request' }, 400);
      }

      const rawCursor = cursors[0];
      const rawLimit = limits[0];
      const parsed = organizationAgentConnectionsQuerySchema.safeParse({
        ...(rawCursor === undefined ? {} : { cursor: rawCursor }),
        ...(rawLimit === undefined ? {} : { limit: Number(rawLimit) }),
      });
      if (!parsed.success) {
        return externalAgentsJsonResponse({ error: 'invalid_request' }, 400);
      }

      return resultResponse(
        await listOrganizationAgentConnections({
          user: auth.user,
          organizationId: orgId,
          ...(parsed.data.cursor === undefined || parsed.data.cursor === null
            ? {}
            : { cursor: parsed.data.cursor }),
          limit:
            parsed.data.limit ?? ORGANIZATION_AGENT_CONNECTIONS_DEFAULT_LIMIT,
        }),
      );
    },
  ),
);
