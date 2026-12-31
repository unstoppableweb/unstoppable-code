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
