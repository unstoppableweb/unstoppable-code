import { v1Route } from '@/lib/observability/api-route';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import {
  authorizeExternalAgentsRequest,
  externalAgentsDecisionCsrfResponse,
  externalAgentsJsonResponse,
  externalAgentsNoStoreRoute,
  readExternalAgentsJson,
} from '@/lib/external-agents/http';
import { resolveExternalAgentsIdentity } from '@/lib/external-agents/identity';
import { removeOrganizationFromAgentConnection } from '@/lib/external-agents/organization-agents';
import { removeOrganizationFromAgentConnectionRequestSchema } from '@/lib/external-agents/organization-agents-contract';
import { getCurrentBrowserSessionRowId } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ orgId: string; connectionId: string }>;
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

export const POST = externalAgentsNoStoreRoute(
  v1Route(
    'organizations/[orgId]/external-agents/[connectionId]/remove',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const identity = await resolveExternalAgentsIdentity(request);
      if (identity === null) {
        return externalAgentsJsonResponse({ error: 'not_found' }, 404);
      }
      const csrfFailure = externalAgentsDecisionCsrfResponse(
        request,
        identity.origin,
      );
      if (csrfFailure !== null) return csrfFailure;

      const { orgId, connectionId } = await params;
      if (!isCanonicalUuid(orgId) || !isCanonicalUuid(connectionId)) {
        return externalAgentsJsonResponse({ error: 'not_found' }, 404);
      }

      const sessionId = await getCurrentBrowserSessionRowId(
        request,
        auth.user.id,
      );
      if (sessionId === null) {
        return externalAgentsJsonResponse({ error: 'Unauthorized' }, 401);
      }

      const parsed = await readExternalAgentsJson(
        request,
        removeOrganizationFromAgentConnectionRequestSchema,
      );
      if (!parsed.ok) return parsed.response;

      return resultResponse(
        await removeOrganizationFromAgentConnection({
          user: auth.user,
          organizationId: orgId,
          connectionId,
          expectedRevision: parsed.value.expectedRevision,
          now: new Date(),
        }),
      );
    },
  ),
);
