import { accountRoute } from '@/lib/observability/api-route';
import { consumeMemorySearchRateLimit } from '@/lib/memory/rate-limit';
import { listFacts, searchFacts } from '@/lib/memory-explorer/facts-service';
import {
  invalidQueryResponse,
  readDate,
  readEvidenceType,
  readLimit,
  readPositiveInteger,
  requireEnabledMemoryExplorerAccess,
} from '@/lib/memory-explorer/route-support';
import { teamErrorResponse } from '@/lib/teams/route-support';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]/memory-explorer/facts',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const { orgId } = await params;
    try {
      const access = await requireEnabledMemoryExplorerAccess(orgId);
      const url = new URL(request.url);
      const query = url.searchParams.get('q')?.trim();
      const limit = readLimit(url.searchParams);
      const evidenceType = readEvidenceType(url.searchParams);
      const actorUserId = readPositiveInteger(url.searchParams, 'actorUserId');
      const from = readDate(url.searchParams, 'from');
      const to = readDate(url.searchParams, 'to', 'end');
      const liveness = url.searchParams.get('liveness') ?? undefined;
      if (evidenceType === null) {
        return invalidQueryResponse('Invalid evidenceType');
      }
      if (actorUserId === null) {
        return invalidQueryResponse('Invalid actorUserId');
      }
      if (from === null || to === null) {
        return invalidQueryResponse('Invalid date filter');
      }
      if (
        liveness !== undefined &&
        liveness !== 'live' &&
        liveness !== 'superseded' &&
        liveness !== 'all'
      ) {
        return invalidQueryResponse('Invalid liveness');
      }

      // Text search honors the same filters as the paged list.
      if (query !== undefined && query.length > 0) {
        // Search reaches the paid embed + rerank pipeline — meter it with the
        // same per-user limiter as the production memory search route.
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
        return Response.json({
          facts: await searchFacts(access.organizationId, query, {
            evidenceType,
            actorUserId,
            from,
            to,
            liveness,
            limit,
          }),
          nextCursor: null,
        });
      }

      return Response.json(
        await listFacts(access.organizationId, {
          evidenceType,
          actorUserId,
          from,
          to,
          liveness,
          cursor: url.searchParams.get('cursor') ?? undefined,
          limit,
        }),
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
