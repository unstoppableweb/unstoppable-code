import { getCurrentFeedbackPrincipal } from '@/lib/feedback/feedback-principal';
import { validateFeedbackAttachmentCommitBody } from '@/lib/feedback/feedback-contracts';
import { commitFeedbackAttachment } from '@/lib/feedback/feedback-service';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

/**
 * Commits a previously uploaded diagnostics zip: verifies the caller owns the
 * quarantined object, then attaches it to the Linear issue. Accepts any
 * authenticated Canopy Cloud user, including guests.
 */
export const POST = v1Route(
  'feedback/reports/attachment-commit',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentFeedbackPrincipal(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const validation = validateFeedbackAttachmentCommitBody(body);
    if (!validation.ok) {
      return Response.json({ error: validation.error }, { status: 400 });
    }

    const result = await commitFeedbackAttachment({
      reporter: {
        externalId: auth.user.externalId,
        email: auth.user.email,
      },
      request: validation.value,
    });
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }

    return Response.json(result.value);
  },
);
