import {
  MEMORY_FEEDBACK_COMMENT_MAX_CHARS,
  MEMORY_FEEDBACK_RATINGS,
  type MemoryFeedbackRating,
  type MemoryFeedbackQueryResponse,
  type MemoryFeedbackRequest,
  type MemoryFeedbackResponse,
} from '@canopy/protocol';
import {
  getCurrentCanopyApiUser,
  organizationMemberships,
} from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { loggerFor } from '@/lib/logger';
import { isMemorySearchAllowed } from '@/lib/memory/config';
import {
  getFactFeedbackState,
  recordFactFeedback,
  type RecordFactFeedbackResult,
} from '@/lib/memory/feedback';
import { consumeMemoryFeedbackRateLimit } from '@/lib/memory/rate-limit';
import { isUuid } from '@/lib/uuid';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

const logger = loggerFor('memory-feedback-route');

function response(result: RecordFactFeedbackResult): Response {
  const body: MemoryFeedbackResponse = result;
  return Response.json(body, { status: 200 });
}

function queryResponse(
  feedback: MemoryFeedbackQueryResponse['feedback'],
  canSubmit: boolean,
): Response {
  const body: MemoryFeedbackQueryResponse = { feedback, canSubmit };
  return Response.json(body, { status: 200 });
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

const RATING_VALUES: readonly string[] = MEMORY_FEEDBACK_RATINGS;

function isRating(value: unknown): value is MemoryFeedbackRating {
  return typeof value === 'string' && RATING_VALUES.includes(value);
}

function parseRequest(value: unknown): MemoryFeedbackRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const organizationExternalId =
    'organizationExternalId' in value
      ? value.organizationExternalId
      : undefined;
  const factId = 'factId' in value ? value.factId : undefined;
  const searchId = 'searchId' in value ? value.searchId : undefined;
  const rating = 'rating' in value ? value.rating : undefined;
  const rawComment = 'comment' in value ? value.comment : undefined;
  if (
    typeof organizationExternalId !== 'string' ||
    !isUuid(organizationExternalId) ||
    typeof factId !== 'string' ||
    !isUuid(factId) ||
    typeof searchId !== 'string' ||
    !isUuid(searchId) ||
    (rating !== undefined && !isRating(rating)) ||
    (rawComment !== undefined &&
      (typeof rawComment !== 'string' ||
        rawComment.trim().length < 1 ||
        rawComment.length > MEMORY_FEEDBACK_COMMENT_MAX_CHARS))
  ) {
    return null;
  }
  const comment =
    typeof rawComment === 'string' ? rawComment.trim() : undefined;
  // A submission carrying neither a rating nor a comment records nothing.
  if (rating === undefined && comment === undefined) return null;
  return {
    organizationExternalId,
    searchId,
    factId,
    ...(rating === undefined ? {} : { rating }),
    ...(comment === undefined ? {} : { comment }),
  };
}

export const POST = v1Route(
  '[brandNamespace]/memory/feedback',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return errorResponse(auth.status, auth.error);

    let body: MemoryFeedbackRequest | null;
    try {
      body = parseRequest(await request.json());
    } catch {
      body = null;
    }
    if (body === null)
      return errorResponse(400, 'Invalid memory feedback request');

    // Mirror the search route's no-oracle stance: non-members and orgs without
    // the memory capability get the same 200 {recorded:false} an unknown fact
    // id produces, so this endpoint cannot probe membership or fact existence
    // across organizations.
    const membership = organizationMemberships(auth.user).find(
      (organization) => organization.externalId === body.organizationExternalId,
    );
    if (
      membership === undefined ||
      !(await isMemorySearchAllowed(membership.id, membership.externalId))
    ) {
      return response({ recorded: false });
    }

    const rateLimit = consumeMemoryFeedbackRateLimit(auth.user.id);
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Memory feedback rate limit exceeded' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    try {
      const result = await recordFactFeedback({
        organizationId: membership.id,
        userId: auth.user.id,
        searchId: body.searchId,
        factId: body.factId,
        rating: body.rating,
        comment: body.comment,
      });
      return response(result);
    } catch (error) {
      logger.error('Memory feedback failed', { error });
      return errorResponse(500, 'Memory feedback failed');
    }
  },
);

export const GET = v1Route(
  '[brandNamespace]/memory/feedback',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return errorResponse(auth.status, auth.error);

    const url = new URL(request.url);
    const organizationExternalId = url.searchParams.get(
      'organizationExternalId',
    );
    const searchId = url.searchParams.get('searchId');
    const factId = url.searchParams.get('factId');
    if (
      organizationExternalId === null ||
      !isUuid(organizationExternalId) ||
      searchId === null ||
      !isUuid(searchId) ||
      factId === null ||
      !isUuid(factId)
    ) {
      return errorResponse(400, 'Invalid memory feedback query');
    }

    const membership = organizationMemberships(auth.user).find(
      (organization) => organization.externalId === organizationExternalId,
    );
    if (
      membership === undefined ||
      !(await isMemorySearchAllowed(membership.id, membership.externalId))
    ) {
      return queryResponse(null, false);
    }

    try {
      const state = await getFactFeedbackState({
        organizationId: membership.id,
        userId: auth.user.id,
        searchId,
        factId,
      });
      return queryResponse(state.feedback ?? null, state.canSubmit);
    } catch (error) {
      logger.error('Memory feedback lookup failed', { error });
      return errorResponse(500, 'Memory feedback lookup failed');
    }
  },
);
