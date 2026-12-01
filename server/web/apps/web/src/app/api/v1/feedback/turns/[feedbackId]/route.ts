// Detail step for turn-level feedback (CAN-1521).
//
// `PATCH`, not a second `POST`: the rating row already exists from step 1, so
// the dialog *amends* it. Skipping the dialog simply never calls this, which
// makes "skip never undoes the rating" the shape of the API rather than a
// runtime guard.
//
// `GET` returns the row including its decrypted comment. Authorized for the
// author and for system admins (`User.role === 'ADMIN'`) only — organization
// admins are never authorized. Denial is a 404, not a 403, so the endpoint
// cannot be used as an existence oracle for feedback ids.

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

/**
 * Retracts a rating the user cleared by clicking the selected thumb again.
 * Without this the next `GET /api/v1/feedback/turns?clientChatId=…` would
 * rehydrate the cleared thumb and read as the app un-doing the click.
 */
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
