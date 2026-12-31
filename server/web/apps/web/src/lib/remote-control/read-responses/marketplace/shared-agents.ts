import { listSharedAgents } from '@/lib/agents/agent-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export function respondSharedAgents(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, (user) =>
    listSharedAgents(user, new URL(request.url).searchParams),
  );
}
