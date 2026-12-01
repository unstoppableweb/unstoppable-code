import { listSharedAgents } from '@/lib/agents/agent-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

/**
 * `GET /api/account/agents/shared`. The route handler and the server-rendered first
 * screen share this responder, so the read has one authorization path and one
 * reader.
 */
export function respondSharedAgents(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, 'agent', (user) =>
    listSharedAgents(user, new URL(request.url).searchParams),
  );
}
