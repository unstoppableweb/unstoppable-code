import { consumeMemorySearchRateLimit } from '@/lib/memory/rate-limit';
import { previewSearch } from '@/lib/memory-explorer/facts-service';
import { MAX_PREVIEW_QUERY_LENGTH } from '@/lib/memory-explorer/preview-query';
import {
  invalidQueryResponse,
  requireEnabledMemoryExplorerAccess,
} from '@/lib/memory-explorer/route-support';
import { accountRoute } from '@/lib/observability/api-route';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

function readQuery(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const query = 'query' in value ? value.query : undefined;
  if (
    typeof query !== 'string' ||
    query.trim().length === 0 ||
    query.length > MAX_PREVIEW_QUERY_LENGTH
  ) {
    return null;
  }
  return query.trim();
}

export const POST = accountRoute(
  'organizations/[orgId]/memory-explorer/preview-search',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      let query: string | null;
      try {
        query = readQuery(await request.json());
      } catch {
        query = null;
      }
      if (query === null) {
        return invalidQueryResponse('Invalid query');
      }

      const rateLimit = await consumeMemorySearchRateLimit(access.userId);
      if (rateLimit.limited) {
        return Response.json(
          {
            error: rateLimit.unavailable
              ? 'Memory search temporarily unavailable'
              : 'Memory search rate limit exceeded',
          },
          {
            status: rateLimit.unavailable ? 503 : 429,
            headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
          },
        );
      }

      return Response.json(await previewSearch(access.organizationId, query));
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
