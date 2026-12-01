import { v1Route } from '@/lib/observability/api-route';
import {
  getCurrentBrowserSessionRowId,
  getCurrentSessionUser,
} from '@/lib/session-user';
import {
  completeSlackLinkForRequest,
  fallbackSlackLinkFrontendOrigin,
  slackLinkCallbackResponse,
} from '@/lib/slack/link/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Slack's redirect after Sign in with Slack (CAN-7606). Links the verified
 * Slack user to the signed-in account and the attempt's computer, then sends
 * the browser (303) to Account → Integrations with
 * `?slack=linked|cancelled|not_installed|failed|expired|unavailable|forwarded_workspace`
 * on the frontend origin the attempt pinned. A signed-out or different session is a
 * refusal, not a 401: the browser always lands back on the page.
 */
export const GET = v1Route(
  'slack/link/callback',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    const user = auth.ok ? auth.user : null;
    const sessionId =
      user === null
        ? null
        : await getCurrentBrowserSessionRowId(request, user.id);
    const result = await completeSlackLinkForRequest(request, {
      user,
      session:
        user === null || sessionId === null
          ? null
          : {
              userId: user.id,
              userExternalId: user.externalId,
              sessionId: String(sessionId),
            },
    });
    return slackLinkCallbackResponse(
      result,
      result.frontendOrigin === null
        ? fallbackSlackLinkFrontendOrigin(request)
        : null,
    );
  },
);
