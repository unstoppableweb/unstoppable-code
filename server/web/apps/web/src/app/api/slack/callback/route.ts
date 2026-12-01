import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  completeSlackInstall,
  slackInstallCallbackResponse,
  slackInstallCallbackUrl,
  slackInstallStartUrl,
} from '@/lib/slack/app-install';
import {
  readSlackInstallStateCookie,
  slackInstallFallbackOrigin,
} from '@/lib/slack/install-http';

/**
 * Slack's redirect after "Add to Slack". Checks the signed `state` against
 * this callback, its lifetime and the browser's nonce cookie, completes the
 * install, and sends the visitor back to `/slack?status=` on the attempt's
 * origin (CAN-7689). A callback with no `state` (an install started inside
 * Slack) goes back through the start route once. Every response clears the
 * nonce cookie. Anonymous by design: the install is not tied to an account.
 * URLs are built on the resolved public origin, never `request.url`, which
 * carries the pod's bind address.
 */
export const GET = publicRoute(
  'slack/callback',
  async (request: Request): Promise<Response> => {
    const origin = await getRequestOrigin();
    const callbackUrl = slackInstallCallbackUrl(origin);
    const fallbackOrigin = await slackInstallFallbackOrigin(request);
    const result = await completeSlackInstall({
      params: new URL(request.url).searchParams,
      stateCookie: readSlackInstallStateCookie(request),
      callbackUrl,
    });
    return slackInstallCallbackResponse(result, {
      fallbackOrigin,
      restartUrl: slackInstallStartUrl(origin, fallbackOrigin),
      callbackUrl,
    });
  },
);
