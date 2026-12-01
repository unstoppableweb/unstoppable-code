import { v1Route } from '@/lib/observability/api-route';
import {
  addMarketplaceResponse,
  resolveV1MarketplaceUser,
} from '@/lib/plugin-marketplaces/route-handlers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = v1Route('plugin-marketplaces', async (request: Request) => {
  const user = await resolveV1MarketplaceUser(request);
  if (user instanceof Response) return user;
  return addMarketplaceResponse(user, request);
});
