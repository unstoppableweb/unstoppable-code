// Turn-level thumbs up/down feedback (CAN-1521).
//
// Deliberately NOT brand-namespaced: this is a product-wide feedback surface,
// not a brand-scoped API, so it lives at `/api/v1/feedback/turns/**` alongside
// the existing `/api/v1/feedback/reports`.
//
// Nothing is uploaded here. There is no attachment, no diagnostics bundle, and
// no signed-upload/commit companion endpoint — the row is the only artifact.

import type { TurnFeedbackListResponse } from '@canopy/protocol/turn-feedback';
import { getCurrentFeedbackPrincipal } from '@/lib/feedback/feedback-principal';
import { parseTurnFeedbackRateRequest } from '@/lib/feedback/turn-feedback-contracts';
import {
  listTurnFeedbackForChat,
  recordTurnFeedback,
} from '@/lib/feedback/turn-feedback-service';
import { v1Route } from '@/lib/observability/api-route';
import { organizationMemberships } from '@/lib/canopy-api-auth';
import { verifyWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol';

export const dynamic = 'force-dynamic';

/** Records (or re-records) the rating for one completed assistant turn. */
export const POST = v1Route(
  'feedback/turns',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentFeedbackPrincipal(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const parsed = parseTurnFeedbackRateRequest(body);
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const owner = verifyWorkOwner(
      {
        kind: 'claim',
        header: request.headers.get(AI_CREDITS_WORK_OWNER_HEADER),
      },
      organizationMemberships(authResult.user),
    );
    const result = await recordTurnFeedback({
      userId: authResult.user.id,
      // Analytics dimension only. Never read back as an authorization input.
      // No claim leaves the field out, so the service stores `null` for a new
      // row and keeps the stored organization on a re-rate. Any claim is
      // explicit: a verified organization stores its id, and Personal, a
      // malformed claim or a non-member organization store `null`.
      ...(owner.status === 'missing'
        ? {}
        : {
            organizationId:
              owner.status === 'verified' && owner.owner.kind === 'organization'
                ? owner.owner.id
                : null,
          }),
      request: parsed.value,
    });
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json(result.value);
  },
);

/** Lists the caller's own ratings for one chat, so reopening rehydrates them. */
export const GET = v1Route(
  'feedback/turns',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentFeedbackPrincipal(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const clientChatId = new URL(request.url).searchParams.get('clientChatId');
    if (clientChatId === null || clientChatId.length === 0) {
      return Response.json(
        { error: 'clientChatId is required' },
        { status: 400 },
      );
    }

    const result = await listTurnFeedbackForChat({
      userId: authResult.user.id,
      clientChatId,
    });
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    const response: TurnFeedbackListResponse = { feedback: result.value };
    return Response.json(response);
  },
);
