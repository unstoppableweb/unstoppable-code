import {
  MEMORY_DELIVERY_OUTCOMES,
  MEMORY_DROP_REASONS,
  type MemoryDeliveredRequest,
  type MemoryDeliveredResponse,
  type MemoryDeliveryOutcome,
  type MemoryDropReason,
} from '@canopy/protocol';
import {
  getCurrentCanopyApiUser,
  organizationMemberships,
} from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { loggerFor } from '@/lib/logger';
import { isMemorySearchAllowed } from '@/lib/memory/config';
import { recordMemoryDelivery } from '@/lib/memory/delivery';
import { isUuid } from '@/lib/uuid';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

const logger = loggerFor('memory-delivered-route');

function response(result: MemoryDeliveredResponse): Response {
  const body: MemoryDeliveredResponse = result;
  return Response.json(body, { status: 200 });
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function isDeliveryOutcome(value: unknown): value is MemoryDeliveryOutcome {
  return MEMORY_DELIVERY_OUTCOMES.some((outcome) => outcome === value);
}

function isDropReason(value: unknown): value is MemoryDropReason {
  return MEMORY_DROP_REASONS.some((reason) => reason === value);
}

function parseRequest(value: unknown): MemoryDeliveredRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const organizationExternalId =
    'organizationExternalId' in value
      ? value.organizationExternalId
      : undefined;
  const searchId = 'searchId' in value ? value.searchId : undefined;
  if (
    typeof organizationExternalId !== 'string' ||
    !isUuid(organizationExternalId) ||
    typeof searchId !== 'string' ||
    !isUuid(searchId)
  ) {
    return null;
  }
  // Attribution fields are optional (absent means a legacy client, treated as
  // delivered), but a present field must be valid — same reject-on-invalid
  // stance as the required fields above.
  const outcome = 'outcome' in value ? value.outcome : undefined;
  if (outcome !== undefined && !isDeliveryOutcome(outcome)) return null;
  const dropReason = 'dropReason' in value ? value.dropReason : undefined;
  if (dropReason !== undefined) {
    // A drop reason only makes sense on a dropped ack.
    if (outcome !== 'dropped' || !isDropReason(dropReason)) return null;
  }
  const clientElapsedMs =
    'clientElapsedMs' in value ? value.clientElapsedMs : undefined;
  if (
    clientElapsedMs !== undefined &&
    (typeof clientElapsedMs !== 'number' || !Number.isFinite(clientElapsedMs))
  ) {
    return null;
  }
  const clientChatId = 'clientChatId' in value ? value.clientChatId : undefined;
  if (
    clientChatId !== undefined &&
    (typeof clientChatId !== 'string' || clientChatId.length === 0)
  ) {
    return null;
  }
  return {
    organizationExternalId,
    searchId,
    ...(outcome !== undefined ? { outcome } : {}),
    ...(dropReason !== undefined ? { dropReason } : {}),
    ...(clientElapsedMs !== undefined ? { clientElapsedMs } : {}),
    ...(clientChatId !== undefined ? { clientChatId } : {}),
  };
}

// No rate limiter here, unlike the feedback route: an ack is a single cheap
// guarded UPDATE keyed by an unguessable uuid the caller already holds, so
// there is no fan-out or storage growth to protect. Revisit if the handler
// ever grows heavier work.
export const POST = v1Route(
  '[brandNamespace]/memory/delivered',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return errorResponse(auth.status, auth.error);

    let body: MemoryDeliveredRequest | null;
    try {
      body = parseRequest(await request.json());
    } catch {
      body = null;
    }
    if (body === null)
      return errorResponse(400, 'Invalid memory delivered request');

    // Mirror the feedback route's no-oracle stance: non-members and orgs
    // without the memory capability get the same 200 {recorded:false} an
    // unknown or already-acked searchId produces, so this endpoint cannot
    // probe membership or search existence across organizations.
    const membership = organizationMemberships(auth.user).find(
      (organization) => organization.externalId === body.organizationExternalId,
    );
    if (
      membership === undefined ||
      !(await isMemorySearchAllowed(membership.id, membership.externalId))
    ) {
      return response({ recorded: false });
    }

    try {
      const result = await recordMemoryDelivery({
        organizationId: membership.id,
        userId: auth.user.id,
        searchId: body.searchId,
        ...(body.outcome !== undefined ? { outcome: body.outcome } : {}),
        ...(body.dropReason !== undefined
          ? { dropReason: body.dropReason }
          : {}),
        ...(body.clientElapsedMs !== undefined
          ? { clientElapsedMs: body.clientElapsedMs }
          : {}),
        ...(body.clientChatId !== undefined
          ? { clientChatId: body.clientChatId }
          : {}),
      });
      // Outcome/reason only — never any text content.
      logger.info('memory.delivery.recorded', {
        outcome: body.outcome ?? 'delivered',
        reason: body.dropReason ?? null,
        recorded: result.recorded,
      });
      return response(result);
    } catch (error) {
      logger.error('Memory delivery ack failed', { error });
      return errorResponse(500, 'Memory delivery ack failed');
    }
  },
);
