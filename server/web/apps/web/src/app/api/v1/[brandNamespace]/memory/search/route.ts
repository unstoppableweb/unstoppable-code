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
/** Shared cap for `query` and `lexicalQuery` (protocol: max 2000 chars). */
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
  // The raw human message is optional context, so emptiness is not a parse
  // failure: an empty-after-trim value is simply treated as absent. Only a
  // wrong type or an over-cap length (same cap as `query`) rejects.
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

    // Debug diagnostics expose internal retrieval signals (lane counts, top
    // rerank/cosine scores, gate state, latency). They are a dev-mode aid, so
    // beyond the caller's `debug: true` opt-in they require BOTH a non-production
    // runtime AND an explicit server-side operator opt-in (MEMORY_SEARCH_DEBUG=1).
    // That keeps them off by default in shared non-prod deployments (staging /
    // preview) that hold real or near-real org data, so no ordinary authenticated
    // caller can turn them on. Even when enabled, diagnostics are returned only
    // after an eligible search clears the calibration gate; all ineligible and
    // gate-fail paths return the same byte-identical empty payload.
    const includeDiagnostics =
      body.debug === true &&
      process.env.NODE_ENV !== 'production' &&
      process.env.MEMORY_SEARCH_DEBUG === '1';

    // Match on the paired (id, externalId) membership structure rather than
    // computing an index in one array and reading it out of another.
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

    // Past this gate the request consumes the rate limiter (so a 429 with
    // Retry-After becomes reachable) and incurs real embed/rerank latency, whereas
    // the gated path above returns an instant empty 200. Those observable signals
    // (429 reachability, latency) therefore only differentiate "eligible member of
    // a memory-enabled org" from other paths for the eligible caller itself:
    // non-members resolve `organizationId` to undefined and get the static empty
    // 200, so they cannot probe an org they do not belong to. This does not leak
    // anything beyond what the account response already tells the SAME caller via
    // its `memorySearch` capability + `memorySearchOrganizationExternalIds`
    // (every eligible org; the deprecated single-org field is its first). The
    // "no leakage via status codes" invariant is intentionally scoped to
    // cross-org / non-member probing; disclosing eligibility to the eligible
    // caller is by design.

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
      // Only surface real engine diagnostics once the calibration gate has
      // cleared (i.e. we are returning facts). The member gate-fail path returns
      // the same byte-identical empty payload as every ineligible path, so neither
      // response shape nor diagnostics content can act as a membership oracle.
      // Gate-fail retrieval internals remain available via server-side logs.
      const response: MemorySearchResponse = result.diagnostics.gatePassed
        ? {
            facts: result.block?.facts ?? [],
            renderedBlock: result.block?.renderedText ?? null,
            ...(includeDiagnostics
              ? { diagnostics: responseDiagnostics(result.diagnostics) }
              : {}),
          }
        : EMPTY_RESPONSE;
      // Searches that inject facts expose their audit-row id to clients for
      // delivery acknowledgement. Commit those rows before returning the id
      // so a fast acknowledgement cannot race the insert and be lost. Empty
      // searches expose no id, so their diagnostics-only writes stay off the
      // response path.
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
