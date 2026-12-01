import { getBrandForCurrentRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { loggerFor } from '@/lib/logger';
import {
  MarketplacePluginFileInputError,
  readMarketplacePluginComponent,
} from '@/lib/plugin-marketplaces/marketplace-plugin-files';

type Context = {
  params: Promise<{ marketplaceId: string; pluginKey: string }>;
};
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export const GET = v1Route(
  'marketplace/plugins/[marketplaceId]/[pluginKey]/files',
  async (request: Request, context: Context): Promise<Response> => {
    const paths = new URL(request.url).searchParams.getAll('path');
    if (paths.length !== 1)
      return Response.json(
        { error: 'Invalid component path' },
        { status: 400, headers },
      );
    try {
      const { marketplaceId, pluginKey } = await context.params;
      const brand = await getBrandForCurrentRequest();
      const content = await readMarketplacePluginComponent(
        brand.id,
        marketplaceId,
        pluginKey,
        paths[0],
      );
      return content
        ? Response.json(content, { headers })
        : Response.json({ error: 'Not found' }, { status: 404, headers });
    } catch (error) {
      if (error instanceof MarketplacePluginFileInputError)
        return Response.json(
          { error: 'Invalid component path' },
          { status: 400, headers },
        );
      loggerFor('marketplace').warn('marketplace.component_read_failed');
      return Response.json({ error: 'Unavailable' }, { status: 503, headers });
    }
  },
);
