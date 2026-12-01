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

/**
 * Starts "Add to Slack" from the `/slack` lander (CAN-7689): sets the
 * host-only nonce cookie on the callback's host and redirects to Slack with a
 * signed `state`. Anonymous and stateless: it writes nothing. A rejected
 * `?from=` or a missing config returns to `/slack?status=failed` on the
 * fallback origin; the rejected value never becomes a redirect target.
 */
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
