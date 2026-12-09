import { accountRoute } from '@/lib/observability/api-route';
import { listSharedBots } from '@/lib/bots/bot-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export const dynamic = 'force-dynamic';
export const GET = accountRoute('account/bots/shared', (request: Request) =>
  sharedMarketplaceAccountRoute(request, (user) =>
    listSharedBots(user, new URL(request.url).searchParams),
  ),
);
