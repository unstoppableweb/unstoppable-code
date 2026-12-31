import { loggerFor } from '@/lib/logger';
import { publicRoute } from '@/lib/observability/api-route';
import {
  slackInstallPageUrl,
  slackInstallStartResponse,
  startSlackInstall,
} from '@/lib/slack/app-install';
import {
  resolveSlackInstallRouting,
  slackInstallFallbackOrigin,
} from '@/lib/slack/install-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const log = loggerFor('slack/install');

export const GET = publicRoute(
  'slack/install',
  async (request: Request): Promise<Response> => {
    const failedLocation = slackInstallPageUrl(
      await slackInstallFallbackOrigin(request),
      'failed',
    );
    const routing = await resolveSlackInstallRouting(request);
    if (!routing.ok) {
      log.warn('Slack install start refused', {
        reason: 'routing_rejected',
        routing: routing.reason,
      });
      return slackInstallStartResponse(null, failedLocation);
    }
    const start = startSlackInstall({ routing: routing.routing });
    if (start === null) {
      log.warn('Slack install start refused', { reason: 'start_unavailable' });
    }
    return slackInstallStartResponse(start, failedLocation);
  },
);
