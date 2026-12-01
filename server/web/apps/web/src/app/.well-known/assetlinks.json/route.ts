import { normalizeHost } from '@/lib/brand';
import { androidAssetLinksForHost } from '@/lib/mobile/androidAppLinks';
import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute(
  '.well-known/assetlinks.json',
  async (request: Request): Promise<Response> => {
    const host = normalizeHost(request.headers.get('host'));
    // This route has its own installed-client allowlist. In particular, the
    // retired production hostname must keep publishing Digital Asset Links
    // without remaining a general brand serving host.
    const assetLinks = androidAssetLinksForHost(host);
    if (assetLinks === null) {
      return new Response('Not found', { status: 404 });
    }

    return Response.json(assetLinks, {
      headers: {
        'Cache-Control': 'public, max-age=3600',
        Vary: 'Host',
      },
    });
  },
);
