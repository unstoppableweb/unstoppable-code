import {
  MODEL_ROUTING_MAX_BODY_BYTES,
  ModelRoutingValidationError,
  parseAutoModelRoutingRequestV1,
} from '@canopy/protocol/model-routing';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForApiUser } from '@/lib/feature-flags/model-library';
import { isGuestPrincipal } from '@/lib/canopy-api-auth';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { isModelRoutingEnabledForApiUser } from '@/lib/feature-flags/model-routing';
import {
  fundingOrganizationOf,
  resolveFundingDecision,
} from '@/lib/llm-proxy/billing-source';
import {
  ModelRoutingDigestConflictError,
  ModelRoutingInProgressError,
  persistAutoModelRoutingFallback,
  replayAutoModelRoutingDecision,
  resolveAutoModelRouting,
} from '@/lib/model-routing/model-routing-service';
import { consumeModelRoutingRateLimit } from '@/lib/model-routing/rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import { resolveRequestWorkOwner } from '@/lib/work-owner/resolve-work-owner';
import { workOwnerRefusalStatus } from '@/lib/work-owner/verified-work-owner';
import { resolvePolicyOwner } from '@/lib/model-policy/model-policy-service';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function handleModelRoutingPost(
  request: Request,
): Promise<Response> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (
    Number.isFinite(contentLength) &&
    contentLength > MODEL_ROUTING_MAX_BODY_BYTES
  ) {
    return json({ error: 'Request body exceeds 64 KiB' }, 413);
  }

  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return json({ error: auth.error }, auth.status);

  const rateLimit = consumeModelRoutingRateLimit(auth.user.id);
  if (rateLimit.limited) {
    return Response.json(
      { error: 'Too many model-routing requests' },
      {
        status: 429,
        headers: {
          ...NO_STORE_HEADERS,
          'Retry-After': String(rateLimit.retryAfterSeconds),
        },
      },
    );
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return json({ error: 'Unable to read request body' }, 400);
  }
  const bodyBytes = new TextEncoder().encode(text).byteLength;
  if (bodyBytes > MODEL_ROUTING_MAX_BODY_BYTES) {
    return json({ error: 'Request body exceeds 64 KiB' }, 413);
  }

  let parsed: ReturnType<typeof parseAutoModelRoutingRequestV1>;
  try {
    parsed = parseAutoModelRoutingRequestV1(JSON.parse(text), bodyBytes);
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof ModelRoutingValidationError
    ) {
      return json(
        { error: error instanceof Error ? error.message : 'Invalid request' },
        400,
      );
    }
    throw error;
  }

  // Verify the claimed work owner before any replay or fallback write
  // (CAN-3462). A missing claim keeps the legacy path and is logged.
  const workOwner = await resolveRequestWorkOwner(
    request,
    auth.user,
    'model-routing/resolve',
  );
  if (workOwner.status === 'refused') {
    return json(
      { error: { code: workOwner.code, message: workOwner.message } },
      workOwnerRefusalStatus(workOwner.code),
    );
  }
  const access = await createModelLibraryAccessResolver(
    { id: auth.user.id, isGuest: isGuestPrincipal(auth.user) },
    () => isModelLibraryRequiresPurchaseForApiUser(auth.user),
  )(workOwner.status === 'verified' ? workOwner.owner : { kind: 'personal' });
  if (access !== 'unlocked')
    return json(
      {
        error: {
          code: isGuestPrincipal(auth.user)
            ? 'guest_model_not_allowed'
            : 'model_locked',
          recovery: isGuestPrincipal(auth.user) ? 'sign_in' : 'add_credits',
          message: 'This model needs an AI Credit purchase.',
        },
      },
      403,
    );
  const policyOwner = await resolvePolicyOwner(
    auth.user,
    workOwner.status === 'verified' ? workOwner.owner : undefined,
  );

  try {
    const routingEnabled = await isModelRoutingEnabledForApiUser(auth.user);
    const replay = await replayAutoModelRoutingDecision({
      userId: auth.user.id,
      request: parsed,
      owner: policyOwner,
    });
    if (replay) return json(replay);

    if (parsed.candidates.length < 2) {
      return json(
        await resolveAutoModelRouting({
          userId: auth.user.id,
          fundingOrganizationId: null,
          request: parsed,
          owner: policyOwner,
        }),
      );
    }

    if (!routingEnabled) {
      return json(
        await persistAutoModelRoutingFallback({
          userId: auth.user.id,
          request: parsed,
          reason: 'policy_blocked',
          owner: policyOwner,
        }),
      );
    }

    const funding = await resolveFundingDecision({
      userId: auth.user.id,
      organization: fundingOrganizationOf(workOwner),
    });
    if (!funding.funded) {
      return json(
        await persistAutoModelRoutingFallback({
          userId: auth.user.id,
          request: parsed,
          reason: 'insufficient_credits',
          owner: policyOwner,
        }),
      );
    }

    return json(
      await resolveAutoModelRouting({
        userId: auth.user.id,
        fundingOrganizationId: funding.fundingOrganizationId,
        request: parsed,
        owner: policyOwner,
      }),
    );
  } catch (error) {
    if (error instanceof ModelRoutingInProgressError) {
      return Response.json(
        { error: { code: error.code, message: error.message } },
        {
          status: 409,
          headers: {
            ...NO_STORE_HEADERS,
            'Retry-After': String(error.retryAfterSeconds),
          },
        },
      );
    }
    if (error instanceof ModelRoutingDigestConflictError) {
      return json({ error: error.message }, 409);
    }
    throw error;
  }
}

export const POST = v1Route('model-routing/resolve', handleModelRoutingPost);
