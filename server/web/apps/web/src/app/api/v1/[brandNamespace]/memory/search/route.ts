import { MEMORY_CONSTANTS } from '@canopy/memory-engine';
import type {
  MemorySearchDiagnostics,
  MemorySearchRequest,
  MemorySearchResponse,
} from '@canopy/protocol';
import {
  getCurrentCanopyApiUser,
  organizationMemberships,
} from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { loggerFor } from '@/lib/logger';
import { isMemorySearchAllowed } from '@/lib/memory/config';
import { getMemoryEngine } from '@/lib/memory/engine';
import { logSearch } from '@/lib/memory/search-log';
import { consumeMemorySearchRateLimit } from '@/lib/memory/rate-limit';
import { isUuid } from '@/lib/uuid';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

const logger = loggerFor('memory-search-route');
const MAX_QUERY_CHARS = 2000;
const EMPTY_RESPONSE: MemorySearchResponse = {
  facts: [],
  renderedBlock: null,
};

function emptyResponse(): Response {
  return Response.json(EMPTY_RESPONSE, { status: 200 });
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function parseRequest(value: unknown): MemorySearchRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const organizationExternalId =
    'organizationExternalId' in value
      ? value.organizationExternalId
      : undefined;
  const query = 'query' in value ? value.query : undefined;
  const lexicalQuery = 'lexicalQuery' in value ? value.lexicalQuery : undefined;
  const limit = 'limit' in value ? value.limit : undefined;
  const debug = 'debug' in value ? value.debug : undefined;
  if (
    typeof organizationExternalId !== 'string' ||
    !isUuid(organizationExternalId) ||
    typeof query !== 'string' ||
    query.length < 1 ||
    query.length > MAX_QUERY_CHARS ||
    (lexicalQuery !== undefined && typeof lexicalQuery !== 'string') ||
    (limit !== undefined &&
      (typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MEMORY_CONSTANTS.MAX_INJECTED_FACTS)) ||
    (debug !== undefined && typeof debug !== 'boolean')
  ) {
    return null;
  }
  const trimmedLexicalQuery = lexicalQuery?.trim();
  if (
    trimmedLexicalQuery !== undefined &&
    trimmedLexicalQuery.length > MAX_QUERY_CHARS
  ) {
    return null;
  }
  return {
    organizationExternalId,
    query,
    ...(trimmedLexicalQuery === undefined || trimmedLexicalQuery.length === 0
      ? {}
      : { lexicalQuery: trimmedLexicalQuery }),
    ...(limit === undefined ? {} : { limit }),
    ...(debug === undefined ? {} : { debug }),
  };
}

function responseDiagnostics(
  diagnostics: Awaited<
    ReturnType<ReturnType<typeof getMemoryEngine>['search']>
  >['diagnostics'],
): MemorySearchDiagnostics {
  const round = (value: number | null): number | null =>
    value === null ? null : Number(value.toFixed(4));
  return {
    laneCounts: diagnostics.laneCounts,
    rerankUsed: diagnostics.rerankUsed,
    topRerankScore: round(diagnostics.topRerankScore),
    topCosineScore: round(diagnostics.topCosineScore),
    gatePassed: diagnostics.gatePassed,
    latencyMs: diagnostics.latencyMs,
  };
}

export const POST = v1Route(
  '[brandNamespace]/memory/search',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return errorResponse(auth.status, auth.error);

    let body: MemorySearchRequest | null;
    try {
      body = parseRequest(await request.json());
    } catch {
      body = null;
    }
    if (body === null)
      return errorResponse(400, 'Invalid memory search request');

    const includeDiagnostics =
      body.debug === true &&
      process.env.NODE_ENV !== 'production' &&
      process.env.MEMORY_SEARCH_DEBUG === '1';

    const membership = organizationMemberships(auth.user).find(
      (organization) => organization.externalId === body.organizationExternalId,
    );
    if (
      membership === undefined ||
      !(await isMemorySearchAllowed(membership.id, membership.externalId))
    ) {
      return emptyResponse();
    }
    const organizationId = membership.id;

    const rateLimit = await consumeMemorySearchRateLimit(auth.user.id);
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

    try {
      const result = await getMemoryEngine().search({
        organizationId,
        text: body.query,
        ...(body.lexicalQuery === undefined
          ? {}
          : { lexicalText: body.lexicalQuery }),
        maxFacts: body.limit ?? MEMORY_CONSTANTS.SEARCH_DEFAULT_LIMIT,
      });
      const response: MemorySearchResponse = result.diagnostics.gatePassed
        ? {
            facts: result.block?.facts ?? [],
            renderedBlock: result.block?.renderedText ?? null,
            ...(includeDiagnostics
              ? { diagnostics: responseDiagnostics(result.diagnostics) }
              : {}),
          }
        : EMPTY_RESPONSE;
      try {
        const { searchId, written } = logSearch({
          userId: auth.user.id,
          organizationId,
          query: body.query,
          diagnostics: result.diagnostics,
          injectedFactIds: result.diagnostics.injectedFactIds,
          truncated: result.block?.truncated ?? false,
        });
        if (response.facts.length > 0) {
          await written;
          response.searchId = searchId;
        } else {
          void written.catch((error: unknown) => {
            logger.warn('Failed to log memory search', { error });
          });
        }
      } catch (error: unknown) {
        logger.warn('Failed to log memory search', { error });
      }
      return Response.json(response, { status: 200 });
    } catch (error) {
      logger.error('Memory search failed', { error });
      return errorResponse(500, 'Memory search failed');
    }
  },
);
