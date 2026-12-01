import { getBrandForCurrentRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { loggerFor } from '@/lib/logger';
import {
  MarketplacePluginFileInputError,
  readMarketplacePluginLogo,
} from '@/lib/plugin-marketplaces/marketplace-plugin-files';

type Context = {
  params: Promise<{ marketplaceId: string; pluginKey: string }>;
};
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export const GET = v1Route(
  'marketplace/plugins/[marketplaceId]/[pluginKey]/logo',
  async (request: Request, context: Context): Promise<Response> => {
    const versions = new URL(request.url).searchParams.getAll('v');
    if (versions.length > 1)
      return new Response(null, { status: 400, headers });
    try {
      const { marketplaceId, pluginKey } = await context.params;
      const brand = await getBrandForCurrentRequest();
      const logo = await readMarketplacePluginLogo(
        brand.id,
        marketplaceId,
        pluginKey,
        versions[0],
      );
      if (!logo) return new Response(null, { status: 404, headers });
      return new Response(Uint8Array.from(logo.content), {
        headers: {
          ...headers,
          'Content-Type': logo.contentType,
          ...(logo.contentType === 'image/svg+xml'
            ? {
                'Content-Security-Policy':
                  "default-src 'none'; script-src 'none'; style-src 'none'; sandbox",
              }
            : {}),
        },
      });
    } catch (error) {
      if (error instanceof MarketplacePluginFileInputError)
        return new Response(null, { status: 400, headers });
      loggerFor('marketplace').warn('marketplace.logo_read_failed');
      return new Response(null, { status: 503, headers });
    }
  },
);
