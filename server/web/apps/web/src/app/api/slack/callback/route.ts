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
