import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';
import { slackHandoffResponse } from '@/lib/slack/link/handoff';
import { startSlackLinkHandoff } from '@/lib/slack/link/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = publicRoute(
  'slack/connect',
  async (request: Request): Promise<Response> => {
    const origin = await getRequestOrigin();
    const intent = new URL(request.url).searchParams.get('intent');
    if (intent !== null) {
      return slackHandoffResponse(
        await startSlackLinkHandoff(request, intent),
        origin,
        intent,
      );
    }
    const target = new URL(
      settingsRouteToPath({ scope: 'account', page: 'integrations' }),
      origin,
    );
    const change = new URL(request.url).searchParams.get('change') === '1';
    target.searchParams.set('slack', change ? 'change' : 'connect');
    return new Response(null, {
      status: 307,
      headers: { Location: target.toString(), 'cache-control': 'no-store' },
    });
  },
);
