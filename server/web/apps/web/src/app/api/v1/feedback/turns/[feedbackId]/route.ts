import { getCurrentFeedbackPrincipal } from '@/lib/feedback/feedback-principal';
import { parseTurnFeedbackDetailRequest } from '@/lib/feedback/turn-feedback-contracts';
import {
  attachTurnFeedbackDetail,
  deleteTurnFeedback,
  readTurnFeedback,
} from '@/lib/feedback/turn-feedback-service';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ feedbackId: string }>;
}

export const PATCH = v1Route<Request, [RouteContext]>(
  'feedback/turns/[feedbackId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const authResult = await getCurrentFeedbackPrincipal(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const { feedbackId } = await context.params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const parsed = parseTurnFeedbackDetailRequest(body);
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const result = await attachTurnFeedbackDetail({
      userId: authResult.user.id,
      feedbackId,
      ...(parsed.value.reason === undefined
        ? {}
        : { reason: parsed.value.reason }),
      ...(parsed.value.comment === undefined
        ? {}
        : { comment: parsed.value.comment }),
    });
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json(result.value);
  },
);

export const DELETE = v1Route<Request, [RouteContext]>(
  'feedback/turns/[feedbackId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const authResult = await getCurrentFeedbackPrincipal(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const { feedbackId } = await context.params;

    const result = await deleteTurnFeedback({
      userId: authResult.user.id,
      feedbackId,
    });
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json(result.value);
  },
);

export const GET = v1Route<Request, [RouteContext]>(
  'feedback/turns/[feedbackId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const authResult = await getCurrentFeedbackPrincipal(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const { feedbackId } = await context.params;

    const result = await readTurnFeedback({
      feedbackId,
      readerUserId: authResult.user.id,
      readerIsSystemAdmin: authResult.user.role === 'ADMIN',
    });
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json(result.value);
  },
);
