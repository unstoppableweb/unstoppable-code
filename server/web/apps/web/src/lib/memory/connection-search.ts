import { MEMORY_CONSTANTS } from '@canopy/memory-engine';
import type {
  MemorySearchDiagnostics,
  MemorySearchResponse,
} from '@canopy/protocol';
import { loggerFor } from '@/lib/logger';
import { isMemorySearchAllowed } from './config';
import { getMemoryEngine } from './engine';
import { consumeMemorySearchRateLimit } from './rate-limit';
import { logSearch } from './search-log';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { requireMembership } from '@/lib/teams/team-service';
import { toolError, type ToolError } from '../mcp-server/tool-errors';

const logger = loggerFor('memory-search-connection');
const EMPTY_RESPONSE: MemorySearchResponse = {
  facts: [],
  renderedBlock: null,
};

export type SearchConnectionMemoryInput = {
  userId: number;
  organizationExternalId: string;
  query: string;
  lexicalQuery?: string;
  limit?: number;
  debug?: boolean;
};

export type SearchConnectionMemoryResult =
  | { ok: true; response: MemorySearchResponse }
  | { ok: false; error: ToolError };

type EngineSearchResult = Awaited<
  ReturnType<ReturnType<typeof getMemoryEngine>['search']>
>;

function emptyResult(): SearchConnectionMemoryResult {
  return { ok: true, response: { ...EMPTY_RESPONSE } };
}

function includeDiagnostics(debug: boolean | undefined): boolean {
  return (
    debug === true &&
    process.env.NODE_ENV !== 'production' &&
    process.env.MEMORY_SEARCH_DEBUG === '1'
  );
}

function responseDiagnostics(
  diagnostics: EngineSearchResult['diagnostics'],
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

function logWriteFailure(error: unknown): void {
  logger.warn('Failed to log memory search', { error });
}

/**
 * Searches organization memory for the authenticated connection user. The
 * membership and memory/Teams gate deliberately precede the paid limiter and
 * retrieval engine, matching the V1 route's non-enumerating empty response.
 */
export async function searchConnectionMemory(
  input: SearchConnectionMemoryInput,
): Promise<SearchConnectionMemoryResult> {
  let membership: Awaited<ReturnType<typeof requireMembership>>;
  try {
    membership = await requireMembership(
      input.userId,
      input.organizationExternalId,
    );
  } catch (error) {
    if (error instanceof TeamServiceError && error.status === 404) {
      return emptyResult();
    }
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The memory search could not complete.',
      ),
    };
  }

  let allowed: boolean;
  try {
    allowed = await isMemorySearchAllowed(
      membership.orgId,
      membership.orgExternalId,
    );
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The memory search could not complete.',
      ),
    };
  }
  if (!allowed) return emptyResult();

  let rateLimit: Awaited<ReturnType<typeof consumeMemorySearchRateLimit>>;
  try {
    rateLimit = await consumeMemorySearchRateLimit(input.userId);
  } catch {
    // The limiter normally maps database outages into `unavailable` itself;
    // keep an unexpected rejection fail-closed as well.
    return {
      ok: false,
      error: toolError(
        'unavailable',
        'Memory search is temporarily unavailable.',
      ),
    };
  }
  if (rateLimit.limited) {
    if (rateLimit.unavailable === true) {
      return {
        ok: false,
        error: toolError(
          'unavailable',
          'Memory search is temporarily unavailable.',
        ),
      };
    }
    return {
      ok: false,
      error: toolError('rate_limited', 'Memory search rate limit exceeded.', {
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      }),
    };
  }

  let result: EngineSearchResult;
  try {
    const lexicalQuery = input.lexicalQuery?.trim();
    result = await getMemoryEngine().search({
      organizationId: membership.orgId,
      text: input.query,
      ...(lexicalQuery === undefined || lexicalQuery.length === 0
        ? {}
        : { lexicalText: lexicalQuery }),
      maxFacts: input.limit ?? MEMORY_CONSTANTS.SEARCH_DEFAULT_LIMIT,
    });
  } catch (error) {
    logger.error('Memory search failed', { error });
    return {
      ok: false,
      error: toolError('internal_error', 'Memory search failed.'),
    };
  }

  const response: MemorySearchResponse = result.diagnostics.gatePassed
    ? {
        facts: result.block?.facts ?? [],
        renderedBlock: result.block?.renderedText ?? null,
        ...(includeDiagnostics(input.debug)
          ? { diagnostics: responseDiagnostics(result.diagnostics) }
          : {}),
      }
    : { ...EMPTY_RESPONSE };

  // Keep the audit-row/searchId lifecycle in parity with the route: a client
  // can acknowledge an injected occurrence only after its row commits, while
  // empty searches never wait on diagnostics-only logging.
  try {
    const { searchId, written } = logSearch({
      userId: input.userId,
      organizationId: membership.orgId,
      query: input.query,
      diagnostics: result.diagnostics,
      injectedFactIds: result.diagnostics.injectedFactIds,
      truncated: result.block?.truncated ?? false,
    });
    if (response.facts.length > 0) {
      await written;
      response.searchId = searchId;
    } else {
      void written.catch(logWriteFailure);
    }
  } catch (error) {
    logWriteFailure(error);
  }

  return { ok: true, response };
}
