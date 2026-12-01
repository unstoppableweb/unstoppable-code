import { v1Route } from '@/lib/observability/api-route';
import { removeResponse } from '@/lib/plugin-marketplaces/desktop-plugin-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ pluginKey: string }>;
}

export const DELETE = v1Route(
  'plugin-marketplaces/desktop/plugins/[pluginKey]',
  async (request: Request, routeContext: RouteContext) => {
    const { pluginKey } = await routeContext.params;
    return removeResponse(request, pluginKey);
  },
);
